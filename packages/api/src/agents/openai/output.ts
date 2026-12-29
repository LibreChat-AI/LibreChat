import { nanoid } from 'nanoid';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type {
  ChatCompletionChoice,
  ChatCompletionRequest,
  ChatCompletionResponse,
  CompletionUsage,
  OpenAIResponseContext,
} from './types';
import type { OpenAIContentAggregator, OpenAIStreamTracker, OpenAIWriter } from './handlers';
import {
  createChatCompletionToolProjection,
  createOpenAIContentAggregator,
  createOpenAIStreamTracker,
  createChunk,
  writeSSE,
} from './handlers';
import { buildNonStreamingResponse, createErrorResponse } from './service';
import { saveStoredChatCompletion, ChatStorageError } from './stored';

export function resolveChatConversationId(
  request: Pick<ChatCompletionRequest, 'conversation_id' | 'store'>,
): string {
  return request.conversation_id ?? (request.store === true ? randomUUID() : nanoid());
}

type StorageArgs = Parameters<typeof saveStoredChatCompletion>;

interface CompletionOutput {
  tracker?: OpenAIStreamTracker;
  projection: ReturnType<typeof createChatCompletionToolProjection>;
  text(value: string): void;
  reasoning(value: string): void;
  complete(
    usage: CompletionUsage,
    finish: ChatCompletionChoice['finish_reason'],
    /** The context and the cost of the run, for a stored answer. */
    record?: StorageArgs[7],
    /** The messages of the request with what plugins added, for a stored answer. */
    messages?: StorageArgs[2],
  ): Promise<ChatCompletionResponse | undefined>;
}

/** Use one terminal projection for the JSON response and the durable copy of either wire mode. */
export function createChatCompletionOutput(input: {
  request: ChatCompletionRequest;
  req: StorageArgs[0];
  writer: OpenAIWriter;
  context: OpenAIResponseContext;
  conversationId: string;
  streaming: boolean;
  signal: AbortSignal;
  storage: StorageArgs[4];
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
  return {
    tracker,
    projection,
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
    async complete(usage, finish, record, messages = request.messages) {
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
      if (request.store === true) {
        await saveStoredChatCompletion(
          input.req,
          input.conversationId,
          messages,
          completion,
          input.storage,
          signal,
          input.keyId,
          record,
        );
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
