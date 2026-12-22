import { randomUUID } from 'node:crypto';
import { Role, TaskState } from '@a2a-js/sdk';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { Message, Part, StreamResponse, Task, TaskStatus } from '@a2a-js/sdk';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { A2AReturnedFile, A2ASeenArtifact } from './artifacts';
import type { A2AAgent } from './card';
import { ArtifactText, renderPart } from './artifacts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { A2ARunError } from './errors';

/** Where a task stands when it waits for the user. Plain data, since it outlives the process. */
export interface A2APause {
  runtimeId: string;
  taskId: string;
  contextId: string;
  /** The remote agent waits for a sign-in that happens elsewhere, not for an answer. */
  auth: boolean;
  seen: A2ASeenArtifact[];
}

export type A2AOutput =
  | { type: 'context'; contextId: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'file'; file: A2AReturnedFile }
  | { type: 'question'; question: string; pause: A2APause }
  | { type: 'revised' };

/** What starts this leg: a message, or a look at a task that was left waiting. */
export type A2AStart =
  | { type: 'send'; parts: Part[]; contextId?: string; pause?: A2APause }
  | { type: 'attach'; pause: A2APause };

export interface A2ATaskInput {
  agent: A2AAgent;
  start: A2AStart;
  runtimeId: string;
  options: A2ARuntimeOptions;
  /** Whether a question of the remote agent can reach the user. */
  canAsk: boolean;
  signal?: AbortSignal;
}

const MIN_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 2000;

const ENDED = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

export function textPart(value: string): Part {
  return {
    content: { $case: 'text', value },
    mediaType: 'text/plain',
    metadata: undefined,
    filename: '',
  };
}

const readMessage = (message: Message | undefined): string =>
  message?.parts.map((part) => renderPart(part)).join('') ?? '';

/** Settles with `work`, or fails as soon as the signal is aborted. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return untilAborted(wait, signal).finally(() => clearTimeout(timer));
};

/** Asks the remote agent to stop. Nothing waits for it, and it may already be done. */
export function cancelA2ATask({ client }: A2AAgent, id: string, timeoutMs: number): void {
  const signal = AbortSignal.timeout(timeoutMs);
  client.cancelTask({ id, tenant: '', metadata: undefined }, { signal }).catch((error) => {
    logger.debug('[a2a] The remote task was not canceled', getSafeErrorMetadata(error));
  });
}

/** One leg of a remote task: from a message, or a look, to its end or its next question. */
class TaskLeg {
  private taskId: string;
  private contextId: string;
  private status?: TaskStatus;
  private message?: Message;
  private thought = '';
  /** Until when a snapshot that still waits for the sign-in is read as "not noticed yet". */
  private graceUntil = 0;
  /** Whether the next snapshot may still show the question that this leg's message answers. */
  private stale = false;
  private readonly text: ArtifactText;
  private readonly signal: AbortSignal;

  constructor(private readonly input: A2ATaskInput) {
    const { start, options, signal } = input;
    this.taskId = start.pause?.taskId ?? '';
    this.contextId = start.pause?.contextId ?? (start.type === 'send' ? start.contextId : '') ?? '';
    this.text = new ArtifactText(options, options.fetchArtifactUrls, start.pause?.seen);
    const deadline = AbortSignal.timeout(options.maxRunMs);
    this.signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  async *run(): AsyncGenerator<A2AOutput, void, undefined> {
    const { agent, start, options } = this.input;
    let settled = false;
    try {
      if (start.type === 'send') {
        this.stale = start.pause != null && agent.streaming;
        yield* this.read((signal) => this.send(start.parts, signal), !agent.streaming);
      } else {
        this.graceUntil = Date.now() + options.maxDisconnectMs;
      }
      if (!this.message) yield* this.follow();
      yield* this.finish();
      settled = true;
    } catch (error) {
      settled = this.ended;
      this.input.signal?.throwIfAborted();
      if (error instanceof A2ARunError) throw error;
      /** The remote agent's own words can be in the error, so neither it nor its text goes on. */
      logger.warn('[a2a] The remote task was lost', getSafeErrorMetadata(error));
      throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
    } finally {
      if (!settled && this.taskId) cancelA2ATask(agent, this.taskId, options.rpcTimeoutMs);
    }
  }

  private get ended(): boolean {
    return this.status != null && ENDED.has(this.status.state);
  }

  private get waiting(): boolean {
    const state = this.status?.state;
    return (
      state === TaskState.TASK_STATE_INPUT_REQUIRED || state === TaskState.TASK_STATE_AUTH_REQUIRED
    );
  }

  private send(parts: Part[], signal: AbortSignal) {
    const { taskId, contextId } = this;
    return this.input.agent.client.sendMessageStream(
      {
        tenant: '',
        metadata: undefined,
        configuration: undefined,
        message: {
          messageId: randomUUID(),
          contextId,
          taskId,
          role: Role.ROLE_USER,
          parts,
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
      },
      { signal },
    );
  }

  /** Reads events until the stream ends, breaks or goes silent, or the task settles. */
  private async *read(
    open: (signal: AbortSignal) => AsyncGenerator<StreamResponse, void, undefined>,
    blocking = false,
  ): AsyncGenerator<A2AOutput, number, undefined> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([this.signal, attempt.signal]);
    const events = open(signal);
    let count = 0;
    try {
      while (true) {
        /** A blocking call is silent until the task is over, so only the run's limit bounds it. */
        const idle = blocking
          ? undefined
          : setTimeout(() => attempt.abort(), this.input.options.idleTimeoutMs);
        const next = await untilAborted(events.next(), signal).finally(() => clearTimeout(idle));
        if (next.done) return count;
        count += 1;
        yield* this.apply(next.value);
        if (this.ended || this.waiting || this.message) return count;
      }
    } catch (error) {
      this.signal.throwIfAborted();
      if (error instanceof A2ARunError) throw error;
      logger.debug('[a2a] The stream was cut', getSafeErrorMetadata(error));
      return count;
    } finally {
      attempt.abort();
    }
  }

  /**
   * Finds the task again after its stream was cut. The message is never sent a second time: the
   * remote agent may have acted on it. The task is read first, since one that is over or that
   * waits for the user can no longer be subscribed to.
   */
  private async *follow(): AsyncGenerator<A2AOutput, void, undefined> {
    const { agent, options } = this.input;
    let deadline = Date.now() + options.maxDisconnectMs;
    let backoff = MIN_BACKOFF_MS;
    while (!this.ended && !this.waiting) {
      if (!this.taskId) throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
      const task = await this.getTask();
      this.stale = false;
      if (task) {
        deadline = Date.now() + options.maxDisconnectMs;
        yield* this.applyTask(task);
        if (this.ended || this.waiting) return;
        if (agent.streaming) {
          const request = { id: this.taskId, tenant: '' };
          const count = yield* this.read((signal) =>
            agent.client.resubscribeTask(request, { signal }),
          );
          if (count > 0) backoff = MIN_BACKOFF_MS;
          if (this.ended || this.waiting) return;
        }
      } else if (Date.now() >= deadline) {
        throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
      }
      await pause(backoff, this.signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }

  private async getTask(): Promise<Task | undefined> {
    const { agent, options } = this.input;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(options.rpcTimeoutMs)]);
    try {
      return await agent.client.getTask({ id: this.taskId, tenant: '' }, { signal });
    } catch (error) {
      this.signal.throwIfAborted();
      logger.debug('[a2a] The task could not be read', getSafeErrorMetadata(error));
      return undefined;
    }
  }

  private async *apply({ payload }: StreamResponse): AsyncGenerator<A2AOutput, void, undefined> {
    if (payload?.$case === 'task') return yield* this.applyTask(payload.value);
    if (payload?.$case === 'message') {
      this.message = payload.value;
      return yield* this.learn('', payload.value.contextId);
    }
    if (payload?.$case === 'statusUpdate') {
      const { taskId, contextId, status } = payload.value;
      yield* this.learn(taskId, contextId);
      this.graceUntil = 0;
      return yield* this.applyStatus(status);
    }
    if (payload?.$case !== 'artifactUpdate' || !payload.value.artifact) return;
    const { taskId, contextId, artifact, append, lastChunk } = payload.value;
    yield* this.learn(taskId, contextId);
    for (const file of this.text.apply(artifact, append, lastChunk)) yield { type: 'file', file };
    yield* this.flush();
  }

  private async *applyTask(task: Task): AsyncGenerator<A2AOutput, void, undefined> {
    yield* this.learn(task.id, task.contextId);
    for (const artifact of task.artifacts) {
      for (const file of this.text.apply(artifact, false, false)) yield { type: 'file', file };
    }
    const state = task.status?.state;
    const answered = this.stale && state === TaskState.TASK_STATE_INPUT_REQUIRED;
    const unnoticed =
      state === TaskState.TASK_STATE_AUTH_REQUIRED && (this.stale || Date.now() < this.graceUntil);
    this.stale = false;
    if (!answered && !unnoticed) yield* this.applyStatus(task.status);
    yield* this.flush();
  }

  private *applyStatus(status: TaskStatus | undefined): Generator<A2AOutput, void, undefined> {
    if (!status) return;
    this.status = status;
    if (status.state !== TaskState.TASK_STATE_WORKING) return;
    yield* this.think(readMessage(status.message));
  }

  private *think(text: string): Generator<A2AOutput, void, undefined> {
    if (!text || text === this.thought) return;
    this.thought = text;
    const { maxArtifactBytes } = this.input.options;
    yield { type: 'thinking', text: `${text.slice(0, maxArtifactBytes)}\n` };
  }

  private *learn(taskId: string, contextId: string): Generator<A2AOutput, void, undefined> {
    this.taskId ||= taskId;
    if (!contextId || contextId === this.contextId) return;
    this.contextId = contextId;
    yield { type: 'context', contextId };
  }

  private *flush(final = false): Generator<A2AOutput, void, undefined> {
    const text = this.text.take(final);
    if (text) yield { type: 'text', text };
  }

  private *finish(): Generator<A2AOutput, void, undefined> {
    if (this.message) {
      const { messageId, parts } = this.message;
      const artifact = { artifactId: messageId, name: '', description: '', parts };
      const whole = { ...artifact, metadata: undefined, extensions: [] };
      for (const file of this.text.apply(whole, false, true)) yield { type: 'file', file };
      return yield* this.flush(true);
    }
    const state = this.status?.state;
    const said = readMessage(this.status?.message);
    yield* this.flush(!this.waiting);
    if (this.text.revised) yield { type: 'revised' };
    if (this.waiting) return yield* this.ask(said, state === TaskState.TASK_STATE_AUTH_REQUIRED);
    if (state === TaskState.TASK_STATE_COMPLETED) {
      if (!this.text.shown && said) yield { type: 'text', text: said };
      return;
    }
    if (state !== TaskState.TASK_STATE_FAILED) throw new A2ARunError(ErrorTypes.A2A_REJECTED);
    yield* this.think(said);
    throw new A2ARunError(ErrorTypes.A2A_TASK_FAILED);
  }

  private *ask(question: string, auth: boolean): Generator<A2AOutput, void, undefined> {
    if (!this.input.canAsk) throw new A2ARunError(ErrorTypes.A2A_QUESTION_UNSUPPORTED);
    const { runtimeId } = this.input;
    const { taskId, contextId } = this;
    const seen = this.text.snapshot();
    yield { type: 'question', question, pause: { runtimeId, taskId, contextId, auth, seen } };
  }
}

export function runA2ATask(input: A2ATaskInput): AsyncGenerator<A2AOutput, void, undefined> {
  return new TaskLeg(input).run();
}
