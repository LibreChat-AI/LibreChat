import { ErrorTypes } from 'librechat-data-provider';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { AIMessageChunk } from '@librechat/agents/langchain/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import type { Part } from '@a2a-js/sdk';
import type { A2AOutput, A2APause, A2AStart } from './task';
import type { A2AReturnedFile } from './artifacts';
import type { A2AFiles } from './files';
import type { A2AAgent } from './card';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { cancelA2ATask, runA2ATask, textPart } from './task';
import { receiveA2AFile, A2A_FILES_TOOL } from './files';
import { renderLink } from './artifacts';
import { connectA2AAgent } from './card';
import { A2ARunError } from './errors';

/** What the user said, and the little that goes with it. Nothing else reaches the agent. */
export interface A2ATurn {
  text: string;
  /** Earlier turns as text, when the remote agent has none of its own for the conversation. */
  history?: string;
  contextId?: string;
}

export interface A2AModelInput {
  runtimeId: string;
  options: A2ARuntimeOptions;
  /** Absent on a resumed run, which reads its question and answer from the conversation. */
  turn?: A2ATurn;
  canAsk: boolean;
  files?: A2AFiles;
  signal?: AbortSignal;
  onContext?: (contextId: string) => void;
  /** Called when a new turn begins, and not when a paused one goes on. */
  onStart?: () => void;
}

/** The limit of a question on the card. A longer one is shown in full above it. */
const MAX_QUESTION_CHARS = 2000;
const REPLY = 'reply';
const DONE = 'done';
const CANCEL = 'cancel';

/** How many runs this process has with each remote agent. */
const active = new Map<string, number>();

function enter(runtimeId: string, limit: number): () => void {
  const count = active.get(runtimeId) ?? 0;
  if (count >= limit) throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  active.set(runtimeId, count + 1);
  return () => {
    const left = (active.get(runtimeId) ?? 1) - 1;
    if (left > 0) active.set(runtimeId, left);
    else active.delete(runtimeId);
  };
}

function isPause(value: unknown): value is A2APause {
  return (
    value != null &&
    typeof value === 'object' &&
    'taskId' in value &&
    'runtimeId' in value &&
    typeof value.taskId === 'string' &&
    typeof value.runtimeId === 'string'
  );
}

function readAnswer(content: unknown): string {
  try {
    const { answers } = JSON.parse(String(content));
    const reply: unknown = answers?.[REPLY];
    return typeof reply === 'string' ? reply : '';
  } catch {
    return '';
  }
}

const createCall = (id: string, name: string, args: object) =>
  new AIMessageChunk({
    content: '',
    tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id, name, args: JSON.stringify(args) }],
  });

/**
 * A remote A2A agent in the place of a run's model. The graph around it stays the usual one, so
 * streaming, Stop, pauses and storage work as they do for any agent. What the graph would give a
 * model is ignored: only the turn, or the user's answer to the agent's own question, is sent.
 */
export class A2AChatModel extends BaseChatModel {
  /** Whether the remote agent's final answer contradicted what was streamed. */
  revised = false;
  /** The question to put once the files that came before it are stored. */
  private question?: AIMessageChunk;
  private started = false;
  private failure?: unknown;

  constructor(private readonly input: A2AModelInput) {
    super({});
  }

  _llmType(): string {
    return 'a2a';
  }

  /** The tools are ours, for the user. The remote agent never hears of them. */
  bindTools(): this {
    return this;
  }

  async _generate(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    manager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    let whole: ChatGenerationChunk | undefined;
    for await (const chunk of this._streamResponseChunks(messages, options, manager)) {
      whole = whole?.concat(chunk) ?? chunk;
    }
    return { generations: [whole ?? toChunk(new AIMessageChunk({ content: '' }))] };
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    manager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    for await (const message of this.respond(messages, options.signal)) {
      const chunk = toChunk(message);
      yield chunk;
      await manager?.handleLLMNewToken(chunk.text, undefined, undefined, undefined, undefined, {
        chunk,
      });
    }
  }

  private async *respond(
    messages: BaseMessage[],
    callSignal?: AbortSignal,
  ): AsyncGenerator<AIMessageChunk> {
    /** Back after the files were stored: the task has nothing more to say, or it has a question. */
    if (this.started) {
      /** Asked again after a failure. The message may have been acted on, so it is not sent twice. */
      if (this.failure != null) throw this.failure;
      yield this.question ?? new AIMessageChunk({ content: '' });
      return;
    }
    this.started = true;
    const { runtimeId, options, files, canAsk } = this.input;
    const signals = [this.input.signal, callSignal].filter((signal) => signal != null);
    const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    signal?.throwIfAborted();
    const leave = enter(runtimeId, options.maxConcurrentRuns);
    try {
      const agent = await connectA2AAgent(options);
      signal?.throwIfAborted();
      const start = await this.getStart(messages, agent, signal);
      if (!start) {
        yield new AIMessageChunk({ content: '' });
        return;
      }
      const received: A2AReturnedFile[] = [];
      const task = runA2ATask({ agent, start, options, runtimeId, canAsk, signal });
      for await (const output of task) {
        if (output.type === 'file') received.push(output.file);
        else yield* this.project(output, agent);
      }
      for (const file of received) yield* this.receive(file, agent, signal);
      if (files?.pending) {
        yield createCall(`a2a_files_${this.input.turn ? 'start' : 'resume'}`, A2A_FILES_TOOL, {});
      } else if (this.question) {
        yield this.question;
      }
    } catch (error) {
      this.failure = error;
      throw error;
    } finally {
      leave();
    }
  }

  private async getStart(
    messages: BaseMessage[],
    agent: A2AAgent,
    signal?: AbortSignal,
  ): Promise<A2AStart | undefined> {
    const { turn, files, runtimeId, options } = this.input;
    if (turn) {
      this.input.onStart?.();
      const { contextId, history, text } = turn;
      const parts: Part[] = [...(history ? [textPart(history)] : []), textPart(text)];
      this.assertSize(parts);
      parts.push(...((await files?.load({ options, agent, signal })) ?? []));
      if (contextId) this.input.onContext?.(contextId);
      return { type: 'send', parts, contextId };
    }

    const last = messages[messages.length - 1];
    const pause = messages
      .map((message) => (message.getType() === 'ai' ? message.additional_kwargs.a2a : undefined))
      .filter(isPause)
      .pop();
    /** The agent may have been pointed at another server since. That one knows no such task. */
    if (last?.getType() !== 'tool' || pause?.runtimeId !== runtimeId) {
      throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
    }
    this.input.onContext?.(pause.contextId);
    const answer = readAnswer(last.content);
    if (pause.auth && answer === DONE) return { type: 'attach', pause };
    if (pause.auth && answer === CANCEL) {
      cancelA2ATask(agent, pause.taskId, options.rpcTimeoutMs);
      return undefined;
    }
    const parts = [textPart(answer)];
    this.assertSize(parts);
    return { type: 'send', parts, pause };
  }

  private assertSize(parts: Part[]): void {
    let bytes = 0;
    for (const { content } of parts) {
      if (content?.$case === 'text') bytes += Buffer.byteLength(content.value);
    }
    if (bytes > this.input.options.maxMessageBytes) {
      throw new A2ARunError(ErrorTypes.A2A_TOO_LARGE);
    }
  }

  private *project(
    output: Exclude<A2AOutput, { type: 'file' }>,
    agent: A2AAgent,
  ): Generator<AIMessageChunk> {
    if (output.type === 'text') yield new AIMessageChunk({ content: output.text });
    if (output.type === 'context') this.input.onContext?.(output.contextId);
    if (output.type === 'revised') this.revised = true;
    if (output.type === 'thinking') {
      const { text } = output;
      yield new AIMessageChunk({ content: '', additional_kwargs: { reasoning_content: text } });
    }
    if (output.type !== 'question') return;
    const { pause, question } = output;
    if (question.length > MAX_QUESTION_CHARS) {
      yield new AIMessageChunk({ content: `\n\n${question}` });
    }
    const shown =
      question.length > MAX_QUESTION_CHARS
        ? `${question.slice(0, MAX_QUESTION_CHARS - 1)}…`
        : question.trim() || 'The agent needs more information.';
    const card = pause.auth
      ? {
          id: REPLY,
          header: 'Sign-in needed',
          question: `The agent at ${agent.host} needs you to sign in somewhere else.`,
          ...(question.trim() && { description: shown }),
          options: [
            { label: "I've done it", value: DONE },
            { label: 'Cancel', value: CANCEL },
          ],
        }
      : { id: REPLY, question: shown };
    const id = `a2a_${pause.taskId}_${Date.now().toString(36)}`;
    const call = createCall(id, ASK_USER_QUESTION_TOOL_NAME, { questions: [card] });
    call.additional_kwargs = { a2a: pause };
    this.question = call;
  }

  /** Keeps a returned file for the tool that stores it, or says where it is when nothing can. */
  private async *receive(
    file: A2AReturnedFile,
    agent: A2AAgent,
    signal?: AbortSignal,
  ): AsyncGenerator<AIMessageChunk> {
    const { files, options } = this.input;
    if (files && (await receiveA2AFile(files, file, { agent, options, signal }))) return;
    const { name, source } = file;
    const content =
      source instanceof URL ? renderLink(name, source) : `\n(${name || 'File'}: not received)\n`;
    yield new AIMessageChunk({ content });
  }
}

function toChunk(message: AIMessageChunk): ChatGenerationChunk {
  const text = typeof message.content === 'string' ? message.content : '';
  return new ChatGenerationChunk({ text, message });
}
