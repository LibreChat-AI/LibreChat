import { TaskState } from '@a2a-js/sdk';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { StreamResponse, Task } from '@a2a-js/sdk';
import type { TaskDetails } from './task';
import { ANSWER_ARTIFACT, isEnded } from './task';
import { notFound } from './errors';

/** The longest a stream goes on without asking again whether its key may still read the task. */
const MAX_RECHECK_MS = 15_000;
/** The first wait for a run that has asked something to let go, which takes it a moment. */
const FIRST_WAIT_MS = 25;

/** Bounds the calls that are held open, in this process and for each key. */
export class StreamSlots {
  private readonly keys = new Map<string, number>();
  private total = 0;

  /** Takes a place and returns how to give it back, or nothing when all are taken. */
  take(key: string, limits: { maxStreams: number; maxStreamsPerKey: number }) {
    const held = this.keys.get(key) ?? 0;
    if (this.total >= limits.maxStreams || held >= limits.maxStreamsPerKey) return undefined;
    this.total++;
    this.keys.set(key, held + 1);
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.total--;
      const left = (this.keys.get(key) ?? 1) - 1;
      if (left > 0) this.keys.set(key, left);
      else this.keys.delete(key);
    };
  }

  get size(): number {
    return this.total;
  }
}

/** The part of a run's job that says how far it is. */
export interface TaskJob {
  status: string;
  createdAt: number;
  preview?: string;
  /** The question or approval it waits for. */
  pendingActionId?: string;
  providerExecutionId?: string;
  /** The run has let go of the task. */
  providerDrained?: boolean;
  terminalPersistencePending?: boolean;
}

/**
 * Whether an answer to what a run asked is accepted now, by the rules of
 * `createResponseDecisionSubmission`: only once the paused run has let go, and only in time.
 */
export function isAnswerable(
  { status, review, resume, cancellationRequestedAt, pendingTerminal }: StoredResponseRecord,
  job: TaskJob | undefined,
): boolean {
  return (
    status === 'requires_action' &&
    review != null &&
    review.expiresAt > Date.now() &&
    !resume &&
    !pendingTerminal &&
    cancellationRequestedAt == null &&
    job?.status === 'requires_action' &&
    job.pendingActionId === review.actionId &&
    job.providerExecutionId === review.providerExecutionId &&
    job.providerDrained === true &&
    job.terminalPersistencePending !== true
  );
}

export interface TaskReader {
  /** Reads the job of a task, only when it is that task's own. */
  readJob: (record: StoredResponseRecord) => Promise<TaskJob | undefined>;
  /** Reads the record alone, for a task that has no job yet or no longer. */
  readRecord: (record: StoredResponseRecord) => Promise<StoredResponseRecord | null>;
  /** Checks the right to read the task and brings its record up to date. */
  refresh: (record: StoredResponseRecord) => Promise<StoredResponseRecord | null>;
  toTask: (
    record: StoredResponseRecord,
    details: Pick<TaskDetails, 'text' | 'answerable'>,
  ) => Promise<Task>;
}

export interface FollowOptions {
  intervalMs: number;
  recheckMs: number;
  /** How long to follow at most. */
  durationMs: number;
  signal: AbortSignal;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** States a task stays in for long. In any other it is about to change, so it is read in full. */
const STEADY = new Set(['queued', 'in_progress', 'running', 'requires_action']);

/**
 * Follows a task from any server until it ends, it asks its caller something or the time is over.
 * Once the key may no longer read it, it is not found, and what was read before is not to be sent.
 * Between changes it reads the run's job alone, once per interval, and sooner while a run that has
 * asked something has not let go yet.
 */
export async function* followTask(
  reader: TaskReader,
  start: StoredResponseRecord,
  { intervalMs, recheckMs, durationMs, signal }: FollowOptions,
): AsyncGenerator<Task, void, undefined> {
  const until = Date.now() + durationMs;
  let record = start;
  let seen: string | undefined;
  let text: string | undefined;
  let checkedAt = -Infinity;
  let answerable = false;
  let wait = FIRST_WAIT_MS;
  while (!signal.aborted) {
    const job = await reader.readJob(record);
    let state = job?.status;
    if (state == null) {
      const current = await reader.readRecord(record);
      if (!current) throw notFound();
      record = current;
      state = current.status;
    }
    const due = Date.now() - checkedAt >= Math.min(recheckMs, MAX_RECHECK_MS);
    // A run says that it pauses before its record holds the question.
    const early =
      state === 'requires_action' &&
      (record.status !== state ||
        (job?.pendingActionId != null && job.pendingActionId !== record.review?.actionId));
    const opened = isAnswerable(record, job) !== answerable;
    const refresh = due || early || opened || state !== seen || !STEADY.has(state);
    const preview = job?.preview ?? text;
    if (refresh) {
      const current = await reader.refresh(record);
      if (signal.aborted) return;
      if (!current) throw notFound();
      record = current;
      checkedAt = Date.now();
    }
    if (refresh || preview !== text) {
      seen = state;
      text = preview;
      answerable = isAnswerable(record, job);
      const task = await reader.toTask(record, { text, answerable });
      if (signal.aborted) return;
      yield task;
      if (isEnded(record) || task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED) return;
    }
    const left = until - Date.now();
    if (left <= 0) return;
    const settling = state === 'requires_action' && !answerable;
    await sleep(Math.min(settling ? wait : intervalMs, intervalMs, left), signal);
    wait = settling ? wait * 2 : FIRST_WAIT_MS;
  }
}

function answerOf(task: Task): string {
  const artifact = task.artifacts.find(({ artifactId }) => artifactId === ANSWER_ARTIFACT);
  const content = artifact?.parts[0]?.content;
  return content?.$case === 'text' ? content.value : '';
}

const messageIdOf = (task: Task): string | undefined => task.status?.message?.messageId;

/** The events that take a client from one reading of a task to the next. */
export function diffTask(before: Task | undefined, task: Task): StreamResponse[] {
  if (!before) return [{ payload: { $case: 'task', value: task } }];
  const events: StreamResponse[] = [];
  const { id: taskId, contextId, status } = task;
  const changed = status?.state !== before.status?.state;
  const known = new Set(before.artifacts.map(({ artifactId }) => artifactId));
  const last = changed && task.status?.state === TaskState.TASK_STATE_COMPLETED;
  for (const artifact of task.artifacts) {
    let append = false;
    let next = artifact;
    if (artifact.artifactId === ANSWER_ARTIFACT) {
      const [old, text] = [answerOf(before), answerOf(task)];
      if (old === text) continue;
      append = old !== '' && text.startsWith(old);
      if (append)
        next = {
          ...artifact,
          parts: artifact.parts.map((part) => ({
            ...part,
            content: { $case: 'text', value: text.slice(old.length) },
          })),
        };
    } else if (known.has(artifact.artifactId)) continue;
    const value = { taskId, contextId, artifact: next, append, lastChunk: last };
    events.push({ payload: { $case: 'artifactUpdate', value: { ...value, metadata: undefined } } });
  }
  if (changed || messageIdOf(before) !== messageIdOf(task))
    events.push({
      payload: { $case: 'statusUpdate', value: { taskId, contextId, status, metadata: undefined } },
    });
  return events;
}
