import { nanoid } from 'nanoid';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type {
  ChatCompletionChoice,
  ChatCompletionRequest,
  ChatCompletionResponse,
  CompletionUsage,
  OpenAIResponseContext,
} from './types';
import type { OpenAIContentAggregator, OpenAIStreamTracker, OpenAIWriter } from './handlers';
import type { StoredChat, StoredChatInput } from './stored';
import type { QuestionExecution } from '../remote/question';
import {
  createChatCompletionToolProjection,
  createOpenAIContentAggregator,
  createOpenAIStreamTracker,
  createChunk,
  writeSSE,
} from './handlers';
import { buildNonStreamingResponse, createErrorResponse } from './service';
import { createStoredChat, ChatStorageError } from './stored';
import { createEarlyQuestion } from '../remote/question';

export function resolveChatConversationId(
  request: Pick<ChatCompletionRequest, 'conversation_id' | 'store'>,
): string {
  return request.conversation_id ?? (request.store === true ? randomUUID() : nanoid());
}

type Storage = Parameters<typeof createStoredChat>[0];

interface CompletionOutput {
  tracker?: OpenAIStreamTracker;
  projection: ReturnType<typeof createChatCompletionToolProjection>;
  text(value: string): void;
  reasoning(value: string): void;
  /** Stores the messages of the request beside the first call of the model. See
   *  `EarlyQuestion.store`. Only a stored completion has it. */
  ask?(execution: QuestionExecution, messages: StoredChatInput[]): void;
  complete(
    usage: CompletionUsage,
    finish: ChatCompletionChoice['finish_reason'],
    /** What only a stored answer keeps. `messages` are those of the request, with what plugins
     *  added. */
    kept?: Partial<
      Pick<Parameters<StoredChat['answer']>[0], 'messages' | 'record' | 'finished' | 'intervention'>
    >,
  ): Promise<ChatCompletionResponse | undefined>;
}

/** Use one terminal projection for the JSON response and the durable copy of either wire mode. */
export function createChatCompletionOutput(input: {
  request: ChatCompletionRequest;
  req: Storage['req'];
  writer: OpenAIWriter;
  context: OpenAIResponseContext;
  conversationId: string;
  streaming: boolean;
  signal: AbortSignal;
  storage: Storage['deps'];
  /** The API key that receives the answer, kept with a stored one. */
  keyId?: string;
}): CompletionOutput {
  const { request, writer, context, signal } = input;
  const options = {
    writer,
    context,
    signal,
    include: request.include,
    retainResults: request.store || undefined,
  };
  const tracker = input.streaming ? createOpenAIStreamTracker(context.mcp) : undefined;
  let aggregator: OpenAIContentAggregator | undefined;
  let projection: CompletionOutput['projection'];
  if (tracker) {
    if (request.store === true) aggregator = createOpenAIContentAggregator();
    projection = createChatCompletionToolProjection({ ...options, streaming: true, tracker });
  } else {
    aggregator = createOpenAIContentAggregator();
    projection = createChatCompletionToolProjection({ ...options, streaming: false, aggregator });
  }
  const chat =
    request.store === true
      ? createStoredChat({
          req: input.req,
          conversationId: input.conversationId,
          model: context.model,
          deps: input.storage,
          keyId: input.keyId,
        })
      : undefined;
  const question = chat && createEarlyQuestion({ logger, logPrefix: '[OpenAI API]' });
  return {
    tracker,
    projection,
    ...(chat &&
      question && {
        ask: (execution: QuestionExecution, messages: StoredChatInput[]) =>
          question.store(execution, () => chat.ask(messages)),
      }),
    text(value) {
      if (!value) return;
      aggregator?.addText(value);
      if (tracker) {
        tracker.addText();
        writeSSE(writer, createChunk(context, { content: value }));
      }
    },
    reasoning(value) {
      if (!value) return;
      aggregator?.addReasoning(value);
      if (tracker) {
        tracker.addReasoning();
        writeSSE(writer, createChunk(context, { reasoning: value }));
      }
    },
    async complete(
      usage,
      finish,
      { messages = request.messages, record, finished, intervention } = {},
    ) {
      if (!aggregator) return;
      const completion = buildNonStreamingResponse(
        context,
        aggregator.getText(),
        aggregator.getReasoning(),
        tracker?.toolCalls ?? aggregator.toolCalls,
        usage,
        true,
        projection.response(),
        finish,
      );
      if (chat) {
        await question?.stored();
        await chat.answer({
          messages,
          response: completion,
          signal,
          record,
          finished,
          intervention,
        });
      }
      return completion;
    },
  };
}

/** A storage failure after response headers is a terminal protocol error frame. */
export function handleChatStorageError(error: unknown, res: Response, fallback: () => void): void {
  if (!(error instanceof ChatStorageError)) return fallback();
  const body = createErrorResponse(error.message, 'server_error', 'chat_storage_unavailable');
  if (!res.headersSent) {
    res.status(503).json(body);
    return;
  }
  writeSSE(res, JSON.stringify(body));
  res.end();
}
