import type { ChannelRunLiveTask, ChannelRunTaskStatus } from 'librechat-data-provider';
import type { SlackStreamChunk } from './slack';
import { presentationFence } from './presentation';
import { SlackWriteError } from './slack';

/** Slack keeps at most 12,000 characters of one stream; the rest waits for the final answer. */
export const PREVIEW_MAX_CHARS = 11_500;
/** Slack ends a stream 10 minutes after it starts; stop it before that. */
export const PREVIEW_LIFETIME_MS = 9 * 60_000;
const REFUSAL_MEMORY_MS = 60 * 60_000;
const IDLE_MS = 15 * 60_000;
const MIN_PAUSE_MS = 5000;
const LONG_NOTE = '\n\n_… the full answer follows when it is complete._';
const VIEW_NOTE = '\n\n_Preparing a formatted view…_';

/**
 * What a streamed reply may show of the answer so far. Each result begins with the result for any
 * shorter text the answer started with, so the stream only ever adds text: a mention is broken
 * up, a trailing piece that could still become a mention or a formatted view waits for the next
 * look, and the text stops at a formatted view or at the stream's limit, with a note.
 */
export function previewText(answer: string): { text: string; note?: string } {
  let end = answer.length;
  let note: string | undefined;
  const view = answer.indexOf(presentationFence);
  if (view >= 0) {
    end = view;
    note = VIEW_NOTE;
  } else {
    for (let size = Math.min(presentationFence.length - 1, answer.length); size > 0; size--) {
      if (presentationFence.startsWith(answer.slice(answer.length - size))) {
        end = answer.length - size;
        break;
      }
    }
    if (end === answer.length && answer.endsWith('<')) end -= 1;
  }
  let text = answer.slice(0, end).replace(/<(?=[@!#])/g, '<\u200B');
  if (text.length > PREVIEW_MAX_CHARS) {
    text = text.slice(0, PREVIEW_MAX_CHARS);
    note = LONG_NOTE;
  }
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return note ? { text, note } : { text };
}

/** How Slack answered a request to start a streamed reply that did not succeed. */
export type PreviewStartFailure =
  | { kind: 'refused'; reason: string }
  | { kind: 'deferred'; retryAfterMs: number }
  | { kind: 'unknown' };

const outages = new Set(['internal_error', 'fatal_error', 'service_unavailable']);

/**
 * The one place that decides whether Slack refused streaming. A refusal created no message: the
 * run is delivered as it would be without a preview. A rate limit may be tried again later. Any
 * other failure may have started a message, so it is never repeated.
 */
export function previewRefusal(error: unknown): PreviewStartFailure {
  if (!(error instanceof SlackWriteError)) return { kind: 'unknown' };
  if (error.outcome === 'retryable')
    return { kind: 'deferred', retryAfterMs: Math.max(MIN_PAUSE_MS, error.retryAfterMs) };
  if (error.platform && !outages.has(error.platform))
    return { kind: 'refused', reason: error.platform };
  if (error.outcome === 'permanent') return { kind: 'refused', reason: 'http_rejected' };
  return { kind: 'unknown' };
}

/** Sanitizes a live tool name for Slack task cards and status text, preventing mention injection. */
export function formatTaskTitle(rawName: string): string {
  const cleaned = rawName
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/<(?=[@!#])/g, '<\u200B')
    .trim();
  const points = [...cleaned];
  if (points.length <= 80) return cleaned || 'tool';
  return `${points.slice(0, 79).join('').trimEnd()}…`;
}

/** Projects only new or changed tool steps into Slack native `task_update` / `plan_update` chunks. */
export function buildTaskChunks(
  tasks: readonly ChannelRunLiveTask[],
  sentTasks: ReadonlyMap<string, ChannelRunTaskStatus>,
  mode: 'timeline' | 'plan',
  planAnnounced: boolean,
): {
  chunks: SlackStreamChunk[];
  planAdded: boolean;
  updates: Array<{ id: string; title: string; status: ChannelRunTaskStatus }>;
} {
  const updates: Array<{ id: string; title: string; status: ChannelRunTaskStatus }> = [];
  for (const task of tasks) {
    if (sentTasks.get(task.id) === task.status) continue;
    updates.push({
      id: task.id,
      title: formatTaskTitle(task.name),
      status: task.status,
    });
  }
  if (!updates.length) return { chunks: [], planAdded: false, updates: [] };
  const chunks: SlackStreamChunk[] = [];
  const planAdded = mode === 'plan' && !planAnnounced;
  if (planAdded) chunks.push({ type: 'plan_update', title: 'Working through steps' });
  for (const item of updates) {
    chunks.push({
      type: 'task_update',
      id: item.id,
      title: item.title,
      status: item.status,
    });
  }
  return { chunks, planAdded, updates };
}

/** A streamed reply this process started and may still add to. */
export interface PreviewStream {
  key: string;
  team: string;
  channel: string;
  ts: string;
  /** The text the stream shows, as `previewText` made it. */
  shown: string;
  startedAt: number;
  lastWrite: number;
  /** Nothing more is written to it until the final answer. */
  closed: boolean;
  /** Active Slack task display mode for this stream, if started with task/plan chunks. */
  taskDisplayMode?: 'timeline' | 'plan';
  /** Last confirmed task status sent to this stream, keyed by task id. */
  tasks?: Map<string, ChannelRunTaskStatus>;
  /** Whether an initial `plan_update` chunk was already sent on this stream. */
  planAnnounced?: boolean;
  /** Terminal tool-call outcomes reported when the response finished, before planning overwrites the view. */
  terminalTasks?: ChannelRunLiveTask[];
}

/** What a run's status message shows since its last recorded text, and when it was last updated. */
export interface LiveStatus {
  /** The recorded status text this one took the place of. */
  revision: number;
  text: string;
  at: number;
}

interface Budget {
  starts: number[];
  appends: number[];
  pausedUntil: number;
}

/**
 * Stream state for the gateway process, not for one worker: shared workspaces make a new worker
 * for every turn, and a bound worker gives up its lease every few polls. Only the lease holder
 * touches a run's entry.
 */
export class Previews {
  private readonly streams = new Map<string, PreviewStream>();
  private readonly budgets = new Map<string, Budget>();
  private readonly refused = new Map<string, number>();
  private readonly chunksRefused = new Map<string, number>();
  private readonly statuses = new Map<string, LiveStatus>();

  stream(runId: string, now: number): PreviewStream | undefined {
    this.sweep(now);
    return this.streams.get(runId);
  }

  keep(runId: string, stream: PreviewStream): void {
    this.streams.set(runId, stream);
  }

  forget(runId: string): void {
    this.streams.delete(runId);
    this.statuses.delete(runId);
  }

  status(runId: string, revision: number, now: number): LiveStatus | undefined {
    this.sweep(now);
    const status = this.statuses.get(runId);
    return status?.revision === revision ? status : undefined;
  }

  setStatus(runId: string, status: LiveStatus): void {
    this.statuses.set(runId, status);
  }

  /** Whether the workspace refused streaming within the last hour. */
  refusedBy(team: string, now: number): boolean {
    return (this.refused.get(team) ?? 0) > now;
  }

  refuse(team: string, now: number): void {
    this.refused.set(team, now + REFUSAL_MEMORY_MS);
  }

  /** Whether the workspace rejected task/plan stream chunks within the last hour. */
  chunksRefusedBy(team: string, now: number): boolean {
    return (this.chunksRefused.get(team) ?? 0) > now;
  }

  refuseChunks(team: string, now: number): void {
    this.chunksRefused.set(team, now + REFUSAL_MEMORY_MS);
  }

  /** Takes one call from the workspace's per-minute budget; false when there is none left. */
  take(team: string, kind: 'start' | 'append', limit: number, now: number): boolean {
    const budget = this.budgets.get(team) ?? { starts: [], appends: [], pausedUntil: 0 };
    this.budgets.set(team, budget);
    if (budget.pausedUntil > now) return false;
    const calls = kind === 'start' ? budget.starts : budget.appends;
    while (calls.length && calls[0] <= now - 60_000) calls.shift();
    if (calls.length >= limit) return false;
    calls.push(now);
    return true;
  }

  /**
   * Least time between two updates of one stream, so that all open streams of the workspace share
   * its budget evenly. Without it a few of them would use it up and every one would then stand still.
   */
  spacing(team: string, limit: number): number {
    let open = 0;
    for (const stream of this.streams.values()) if (stream.team === team && !stream.closed) open++;
    return (open * 60_000) / limit;
  }

  /** After a rate limit, no preview call for the workspace until Slack's wait has passed. */
  pause(team: string, waitMs: number, now: number): void {
    const budget = this.budgets.get(team) ?? { starts: [], appends: [], pausedUntil: 0 };
    budget.pausedUntil = now + Math.max(MIN_PAUSE_MS, waitMs);
    this.budgets.set(team, budget);
  }

  private sweep(now: number): void {
    for (const [runId, stream] of this.streams)
      if (now - Math.max(stream.lastWrite, stream.startedAt) > IDLE_MS) this.streams.delete(runId);
    for (const [runId, status] of this.statuses)
      if (now - status.at > IDLE_MS) this.statuses.delete(runId);
    for (const [team, until] of this.refused) if (until <= now) this.refused.delete(team);
    for (const [team, budget] of this.budgets)
      if (
        budget.pausedUntil <= now &&
        budget.starts.every((at) => at <= now - 60_000) &&
        budget.appends.every((at) => at <= now - 60_000)
      )
        this.budgets.delete(team);
  }
}
