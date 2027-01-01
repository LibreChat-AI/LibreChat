import { logger } from '@librechat/data-schemas';
import {
  Constants,
  ContentTypes,
  isFailedToolOutput,
  CHANNEL_PREVIEW_MAX_CHARS,
} from 'librechat-data-provider';
import type { ChannelRunActivity, ChannelRunLiveTask } from 'librechat-data-provider';
import type { MessageContentComplex } from '@librechat/agents';

const MAX_PREVIEW_TASKS = 20;
const MAX_TASK_ID_CHARS = 64;
const MAX_TASK_NAME_CHARS = 80;

export function handoffTarget(name: unknown): string | undefined {
  return typeof name === 'string' && name.startsWith(Constants.LC_TRANSFER_TO_)
    ? name.slice(Constants.LC_TRANSFER_TO_.length)
    : undefined;
}

export type HandoffName = (id: string) => string | null | undefined;

/** Sanitizes a tool-call identifier and display name for live/terminal task chunks. */
export function sanitizePreviewTaskIdentity(
  rawId: unknown,
  rawName: unknown,
  fallbackIndex: number,
  handoffName?: HandoffName,
): { id: string; name: string } | undefined {
  const target = handoffTarget(rawName);
  const name = target == null ? rawName : target && handoffName?.(target);
  const cleanedName =
    typeof name === 'string'
      ? name
          .replace(/(?:(?!\u200D)[\p{Cc}\p{Cf}])+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  if (!cleanedName && target == null) return undefined;
  const cleanedId =
    typeof rawId === 'string' ? rawId.replace(/[^\w:.-]/g, '').slice(0, MAX_TASK_ID_CHARS) : '';
  return {
    id: cleanedId || `step-${fallbackIndex}`,
    name: [...cleanedName].slice(0, MAX_TASK_NAME_CHARS).join('') || 'Agent',
  };
}

/** Publishes the answer so far of one run segment, and what the run is doing. */
export interface AnswerPreview {
  /** Called with the answer's content parts after each answer event; writes at most once per interval. */
  update: (parts: ReadonlyArray<MessageContentComplex | undefined>) => void;
  /** Called when the run thinks, uses tools or writes; only a change is written. */
  report: (activity: ChannelRunActivity) => void;
  /**
   * The segment ended: nothing more is written. A run resumed after a pause shares the job's
   * generation, so a late write from the paused segment would otherwise overwrite newer text.
   */
  close: () => void;
}

/**
 * Text written before and after a tool call, as separate paragraphs. `after` may still be growing:
 * the gap counts the line breaks it starts with, so an earlier result stays the start of a later one.
 */
export function joinAnswer(before: string, after: string): string {
  if (!before || !after) return before + after;
  const breaks = /\n*$/.exec(before)![0].length + /^\n*/.exec(after)![0].length;
  return before + '\n'.repeat(Math.max(2 - breaks, 0)) + after;
}

/** The answer's text parts, joined as `responseOutputText` joins them, so a preview is its start. */
export function answerText(parts: ReadonlyArray<MessageContentComplex | undefined>): string {
  let text = '';
  let segment = '';
  for (const part of parts) {
    if (part?.type === ContentTypes.TOOL_CALL) {
      text = joinAnswer(text, segment);
      segment = '';
    } else if (part?.type === ContentTypes.TEXT && typeof part.text === 'string')
      segment += part.text;
  }
  return joinAnswer(text, segment);
}

/**
 * Extracts bounded, sanitized tool-call names and statuses for live progress streaming.
 * Never includes tool arguments, credentials, or tool outputs.
 */
export function answerTasks(
  parts: ReadonlyArray<MessageContentComplex | undefined>,
  handoffName?: HandoffName,
): ChannelRunLiveTask[] {
  const tasks: ChannelRunLiveTask[] = [];
  let index = 0;
  for (const part of parts) {
    if (part?.type !== ContentTypes.TOOL_CALL || !('tool_call' in part) || !part.tool_call)
      continue;
    index++;
    const tc = part.tool_call as {
      id?: unknown;
      name?: unknown;
      progress?: unknown;
      output?: unknown;
      error?: unknown;
      runStepStatus?: unknown;
    };
    const identity = sanitizePreviewTaskIdentity(tc.id, tc.name, index, handoffName);
    if (!identity) continue;
    let status: ChannelRunLiveTask['status'] = 'in_progress';
    if (
      tc.error != null ||
      tc.runStepStatus === 'failed' ||
      tc.runStepStatus === 'cancelled' ||
      (typeof tc.output === 'string' && isFailedToolOutput(tc.output))
    )
      status = 'error';
    // A model can announce a transfer and then fall back. Only the SDK can confirm the switch.
    else if (
      handoffTarget(tc.name) == null &&
      (tc.output != null || tc.progress === 1 || tc.runStepStatus === 'completed')
    )
      status = 'complete';
    tasks.push({ ...identity, status });
  }
  return tasks.length > MAX_PREVIEW_TASKS ? tasks.slice(-MAX_PREVIEW_TASKS) : tasks;
}

function tasksDigest(tasks: readonly ChannelRunLiveTask[]): string {
  return tasks.map((task) => `${task.id}:${task.status}:${task.name}`).join('|');
}

/**
 * Publishes the answer so far for a reader in another process, without a write per token: at most
 * one write per `intervalMs`, never two at once, and only when something changed. Text that arrives
 * inside an interval is written when it ends, so a long tool call does not hide the last sentence.
 * A failed write is logged once and never fails the run; the final answer comes from the stored
 * response.
 */
export function createAnswerPreview(options: {
  intervalMs: number;
  handoffName?: (id: string, refresh: () => void) => string | undefined;
  /** Text the run had written before it paused, which its final answer starts with. */
  prefix?: string;
  write: (
    preview: string,
    length: number,
    activity?: ChannelRunActivity,
    tasks?: ChannelRunLiveTask[],
  ) => Promise<void>;
  now?: () => number;
}): AnswerPreview {
  const now = options.now ?? Date.now;
  const prefix = options.prefix ?? '';
  let latest: ReadonlyArray<MessageContentComplex | undefined> = [];
  let last = -Infinity;
  let written = prefix.length > 0 ? undefined : '';
  let writtenTasks = '';
  let activity: ChannelRunActivity | undefined;
  let reported: ChannelRunActivity | undefined;
  let busy = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  let closed = false;
  const schedule = (): void => {
    if (timer || closed) return;
    timer = setTimeout(flush, Math.max(last + options.intervalMs - now(), 0));
    timer.unref?.();
  };
  function flush(): void {
    timer = undefined;
    if (closed) return;
    if (busy) {
      pending = true;
      return;
    }
    if (now() - last < options.intervalMs) {
      schedule();
      return;
    }
    pending = false;
    const text = joinAnswer(prefix, answerText(latest));
    const tasks = answerTasks(latest, (id) => options.handoffName?.(id, changed));
    const digest = tasksDigest(tasks);
    const current = activity;
    if (text === written && current === reported && digest === writtenTasks) return;
    busy = true;
    last = now();
    const call = tasks.length
      ? options.write(text.slice(0, CHANNEL_PREVIEW_MAX_CHARS), text.length, current, tasks)
      : options.write(text.slice(0, CHANNEL_PREVIEW_MAX_CHARS), text.length, current);
    call
      .then(() => {
        written = text;
        reported = current;
        writtenTasks = digest;
      })
      .catch(() => {
        if (!warned) logger.warn('[AnswerPreview] The answer so far could not be published');
        warned = true;
      })
      .finally(() => {
        busy = false;
        if (pending) schedule();
      });
  }
  const changed = (): void => {
    if (closed) return;
    if (busy) pending = true;
    else if (!timer) flush();
  };
  return {
    update: (parts) => {
      if (closed) return;
      latest = parts;
      changed();
    },
    report: (next) => {
      if (closed || next === activity) return;
      activity = next;
      changed();
    },
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
