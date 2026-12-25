import { randomUUID } from 'node:crypto';
import { Role, TaskState } from '@a2a-js/sdk';
import { ErrorTypes } from 'librechat-data-provider';
import type { Artifact, Message, Part, StreamResponse, Task, TaskStatus } from '@a2a-js/sdk';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { A2APause, A2AQuestion, A2AUsed } from './question';
import type { A2AReturnedFile } from './artifacts';
import type { A2AAgent } from './card';
import type { A2AStep } from './parts';
import { ArtifactText, ArtifactThoughts, renderPart } from './artifacts';
import { isADKEvent, readMessage, readParts } from './parts';
import { A2AFetchError } from './fetch';
import { A2ARunError } from './errors';
import { StepFilter } from './steps';

export type A2AOutput =
  | { type: 'context'; contextId: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'file'; file: A2AReturnedFile }
  | { type: 'step'; step: A2AStep }
  | { type: 'question'; question: A2AQuestion }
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
  /** How many steps to report. None when nobody would see them. */
  maxSteps: number;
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

function isSizeError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current != null; depth += 1) {
    if (current instanceof A2AFetchError && current.reason === 'size') return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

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
export function cancelA2ATask({ client, log }: A2AAgent, id: string, timeoutMs: number): void {
  const signal = AbortSignal.timeout(timeoutMs);
  client.cancelTask({ id, tenant: '', metadata: undefined }, { signal }).catch((error) => {
    log('debug', 'The remote task was not canceled', error);
  });
}

/** One leg of a remote task: from a message, or a look, to its end or its next question. */
class TaskLeg {
  private taskId: string;
  private contextId: string;
  private status?: TaskStatus;
  private message?: Message;
  private thought = '';
  private readonly used: Omit<A2AUsed, 'steps'>;
  private readonly thoughts: ArtifactThoughts;
  /**
   * Google ADK sends each message as a status, and the last one once more as the artifact. A
   * message is held back until the next event tells whether it was the answer.
   */
  private held = '';
  private adk = false;
  /** Until when a snapshot that still waits for the sign-in is read as "not noticed yet". */
  private graceUntil = 0;
  /** Whether the next snapshot may still show the question that this leg's message answers. */
  private stale = false;
  private readonly text: ArtifactText;
  private readonly steps: StepFilter;
  private readonly signal: AbortSignal;

  constructor(private readonly input: A2ATaskInput) {
    const { start, options, signal } = input;
    this.taskId = start.pause?.taskId ?? '';
    this.contextId = start.pause?.contextId ?? (start.type === 'send' ? start.contextId : '') ?? '';
    this.text = new ArtifactText(options, options.fetchArtifactUrls, start.pause?.seen);
    this.thoughts = new ArtifactThoughts(start.pause?.thoughts);
    const { steps: seen, open, used } = start.pause ?? {};
    this.used = { text: used?.text ?? 0, thinking: used?.thinking ?? 0 };
    this.steps = new StepFilter(input.maxSteps, { seen, open, count: used?.steps });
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
      if (error instanceof A2ARunError) {
        if (error.code === ErrorTypes.A2A_UNAVAILABLE) agent.invalidate?.();
        throw error;
      }
      if (isSizeError(error)) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
      /** The remote agent's own words can be in the error, so neither it nor its text goes on. */
      agent.log('warn', 'The remote task was lost', error);
      agent.invalidate?.();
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
    const { agent, start } = this.input;
    return agent.client.sendMessageStream(
      {
        tenant: '',
        metadata: undefined,
        /** Without a stream the answer would be the first to name the task, too late for Stop. */
        configuration:
          agent.streaming || start.pause
            ? undefined
            : {
                acceptedOutputModes: [],
                returnImmediately: true,
                taskPushNotificationConfig: undefined,
              },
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
        /** A call without a stream may be silent until the task is over. The run's limit bounds it. */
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
      if (isSizeError(error)) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
      this.input.agent.log('debug', 'The stream was cut', error);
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
      if (isSizeError(error)) throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
      agent.log('debug', 'The task could not be read', error);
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
      const { taskId, contextId, status, metadata } = payload.value;
      this.adk ||= isADKEvent(metadata);
      yield* this.learn(taskId, contextId);
      this.graceUntil = 0;
      return yield* this.applyStatus(status);
    }
    if (payload?.$case !== 'artifactUpdate' || !payload.value.artifact) return;
    const { taskId, contextId, artifact, append, lastChunk } = payload.value;
    yield* this.learn(taskId, contextId);
    yield* this.applyArtifact(artifact, append, lastChunk);
    yield* this.flush();
  }

  private async *applyTask(task: Task): AsyncGenerator<A2AOutput, void, undefined> {
    yield* this.learn(task.id, task.contextId);
    for (const artifact of task.artifacts) yield* this.applyArtifact(artifact, false, false);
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
    if (status.state !== TaskState.TASK_STATE_WORKING || !status.message) return;
    yield* this.release();
    const { thoughts, text, steps } = readMessage(status.message, renderPart);
    yield* this.think(thoughts);
    if (this.adk && !steps.some(({ kind }) => kind === 'call')) this.held = text;
    else yield* this.think(text);
    yield* this.report(steps);
  }

  private *applyArtifact(
    artifact: Artifact,
    append: boolean,
    closed: boolean,
  ): Generator<A2AOutput, void, undefined> {
    const { artifactId: id, parts } = artifact;
    const { text, thoughts, steps } = readParts(parts, renderPart);
    if (text && text === this.held) this.held = '';
    yield* this.release();
    if (thoughts) {
      const added = this.thoughts.take(id, thoughts, append);
      if (append || thoughts !== this.thought) yield* this.reason(added);
    }
    for (const file of this.text.apply(artifact, append, closed)) yield { type: 'file', file };
    if (steps.length === 0) return;
    yield* this.flush();
    yield* this.report(steps);
  }

  private *report(steps: A2AStep[]): Generator<A2AOutput, void, undefined> {
    for (const step of this.steps.take(steps)) yield { type: 'step', step };
  }

  /** Shows a message that was held back, now that it was not the answer. */
  private *release(): Generator<A2AOutput, void, undefined> {
    const text = this.held;
    this.held = '';
    yield* this.think(text);
  }

  private *reason(text: string): Generator<A2AOutput, void, undefined> {
    const left = this.input.options.maxArtifactBytes - this.used.thinking;
    if (!text || left <= 0) return;
    this.used.thinking += text.length;
    yield { type: 'thinking', text: text.slice(0, left) };
  }

  private *think(text: string): Generator<A2AOutput, void, undefined> {
    if (!text || text === this.thought) return;
    this.thought = text;
    yield* this.reason(`${text}\n`);
  }

  private *learn(taskId: string, contextId: string): Generator<A2AOutput, void, undefined> {
    this.taskId ||= taskId;
    if (!contextId || contextId === this.contextId) return;
    this.contextId = contextId;
    yield { type: 'context', contextId };
  }

  private *flush(stop = false): Generator<A2AOutput, void, undefined> {
    const text = this.text.take(stop);
    if (text) yield { type: 'text', text: this.count(text) };
  }

  private *finish(): Generator<A2AOutput, void, undefined> {
    if (this.message) {
      const { messageId, parts } = this.message;
      const artifact = { artifactId: messageId, name: '', description: '', parts };
      const whole = { ...artifact, metadata: undefined, extensions: [] };
      yield* this.applyArtifact(whole, false, true);
      yield* this.report(readMessage(this.message, renderPart).steps);
      return yield* this.flush(true);
    }
    const state = this.status?.state;
    const { text: said, steps } = readMessage(this.status?.message, renderPart);
    if (state === TaskState.TASK_STATE_COMPLETED || this.waiting) yield* this.report(steps);
    yield* this.flush(true);
    if (this.text.revised) yield { type: 'revised' };
    if (state === TaskState.TASK_STATE_COMPLETED) {
      const text = said || this.held;
      if (!this.text.shown && text) yield { type: 'text', text: this.count(text) };
      return;
    }
    yield* this.release();
    if (this.waiting) return yield* this.ask(said, steps);
    /** What the agent said about it can hold its internals, so it is shown nowhere. */
    throw new A2ARunError(
      state === TaskState.TASK_STATE_FAILED ? ErrorTypes.A2A_TASK_FAILED : ErrorTypes.A2A_REJECTED,
    );
  }

  /** The text of an answer is stored as one, so all of it has the limit of an artifact. */
  private count(text: string): string {
    this.used.text += Buffer.byteLength(text);
    if (this.used.text <= this.input.options.maxArtifactBytes) return text;
    throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
  }

  private *ask(text: string, steps: A2AStep[]): Generator<A2AOutput, void, undefined> {
    if (!this.input.canAsk) throw new A2ARunError(ErrorTypes.A2A_QUESTION_UNSUPPORTED);
    const { runtimeId } = this.input;
    const { taskId, contextId } = this;
    const seen = this.text.snapshot();
    const auth = this.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED;
    const call = steps.find(({ waits }) => waits);
    const question = this.count(text);
    const { seen: shown, open, count } = this.steps.snapshot();
    const used = { ...this.used, steps: count };
    const pause: A2APause = { runtimeId, taskId, contextId, auth, seen, used };
    pause.steps = shown;
    pause.open = open;
    pause.thoughts = this.thoughts.snapshot();
    if (call) pause.call = { id: call.id, name: call.name };
    yield { type: 'question', question: { text: question, call, pause } };
  }
}

export function runA2ATask(input: A2ATaskInput): AsyncGenerator<A2AOutput, void, undefined> {
  return new TaskLeg(input).run();
}
