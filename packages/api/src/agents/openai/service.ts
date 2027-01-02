import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { Response as ServerResponse, Request, RequestHandler } from 'express';
import type {
  ChatCompletionChoice,
  ChatCompletionResponse,
  ConvertedChatMessage,
  OpenAIResponseContext,
  ChatCompletionRequest,
  OpenAIErrorResponse,
  CompletionUsage,
  ChatMessage,
  ToolCall,
} from './types';
import type { AssistantConfig } from '../../protection/assistant';
import type { ServerToolResultFields } from './types';
import type { DocumentBlock } from '~/types';
import { hasNothingToSend, invokesSkill, NOTHING_TO_SEND_MESSAGE } from '../remote/empty';
import { requiresAssistantProtection } from '../../protection/assistant';
import { describeInvalidCodeDecision } from '~/code/decision';
import { describeInvalidParameter } from '../remote/ranges';
import { getSafeErrorText } from '../../utils/errors';
import { readChatToolHistory } from './toolHistory';
import { MAX_STORED_CHAT_INPUTS } from './limits';
import { validateChatIncludes } from './results';

/**
 * Agent type from librechat-data-provider
 */
interface Agent {
  id: string;
  name?: string;
  model?: string;
  provider: string;
  tools?: string[];
  instructions?: string;
  model_parameters?: Record<string, unknown>;
  tool_resources?: Record<string, unknown>;
  tool_options?: Record<string, unknown>;
  [key: string]: unknown;
}

export type { ConvertedChatMessage } from './types';

/**
 * Convert OpenAI messages to LibreChat format
 */
export function convertMessages(
  messages: ChatMessage[],
  files?: ReadonlyMap<object, DocumentBlock>,
): ConvertedChatMessage[] {
  return messages.map((msg) => {
    let content: string | unknown[];
    if (typeof msg.content === 'string') {
      content = msg.content;
    } else if (msg.content) {
      content = msg.content.map((part) => {
        if (part.type === 'file' && files?.has(part)) return files.get(part);
        if (part.type === 'refusal' && msg.role === 'assistant') {
          return { type: 'text', text: part.refusal };
        }
        if (part.type === 'text') {
          return { type: 'text', text: part.text };
        }
        if (part.type === 'image_url') {
          return { type: 'image_url', image_url: part.image_url };
        }
        return part;
      });
    } else {
      content = '';
    }

    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((call) => {
          if (call == null || typeof call !== 'object') {
            return call;
          }
          const sanitized = { ...(call as unknown as Record<string, unknown>) };
          delete sanitized.mcpServerName;
          return sanitized;
        })
      : msg.tool_calls;

    return {
      role: msg.role === 'developer' ? 'system' : msg.role,
      content,
      ...(msg.name && { name: msg.name }),
      ...(toolCalls && { tool_calls: toolCalls }),
      ...(msg.tool_call_id && { tool_call_id: msg.tool_call_id }),
    };
  });
}

/** Text of a system message's content, or `null` when it carries anything but text. */
function getSystemMessageText(content: unknown): string | null {
  if (typeof content === 'string') {
    return content;
  }
  if (content == null) {
    return '';
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const texts: string[] = [];
  for (const part of content) {
    if (part == null || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text') {
      return null;
    }
    const text = (part as { text?: unknown }).text;
    texts.push(typeof text === 'string' ? text : '');
  }
  return texts.join('\n');
}

/**
 * Moves a request's leading `system` messages into the agent's instructions.
 *
 * The run sends the agent's instructions (with any tool context) as its own system
 * message ahead of the request's messages, so a client system message would reach the
 * model as a second one. Chat templates that accept a single system message at the
 * start, such as Qwen's, reject that request. A leading system message with non-text
 * content stops the merge and stays in place.
 */
export function mergeLeadingSystemMessages<
  T extends { role: string; content?: unknown },
  I extends string | null | undefined = string | undefined,
>(messages: T[], instructions?: I): { messages: T[]; instructions: string | I } {
  const texts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'system') {
      break;
    }
    const text = getSystemMessageText(message.content);
    if (text == null) {
      break;
    }
    texts.push(text);
  }
  if (texts.length === 0) {
    return { messages, instructions: instructions as I };
  }
  const merged = [instructions ?? '', ...texts]
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n\n');
  return {
    messages: messages.slice(texts.length),
    instructions: merged !== '' ? merged : (instructions as I),
  };
}

/**
 * Create an error response in OpenAI format
 */
export function createErrorResponse(
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
): OpenAIErrorResponse {
  return {
    error: {
      message,
      type,
      param: null,
      code,
    },
  };
}

/**
 * Send an error response
 */
export function sendErrorResponse(
  res: ServerResponse,
  statusCode: number,
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
): void {
  res.status(statusCode).json(createErrorResponse(message, type, code));
}

/**
 * Validation result types for chat completion requests
 */
export type ChatCompletionValidationSuccess = { valid: true; request: ChatCompletionRequest };
export type ChatCompletionValidationFailure = { valid: false; error: string };
export type ChatCompletionValidationResult =
  | ChatCompletionValidationSuccess
  | ChatCompletionValidationFailure;

/**
 * Type guard for validation failure
 */
export function isChatCompletionValidationFailure(
  result: ChatCompletionValidationResult,
): result is ChatCompletionValidationFailure {
  return !result.valid;
}

/**
 * Validate the chat completion request
 */
export function validateRequest(
  body: unknown,
  {
    agent,
    admitsWorkspaceDecisions = false,
  }: {
    admitsWorkspaceDecisions?: boolean;
    /** The agent asked for, which decides what a system message of the caller is. */
    agent?: Parameters<typeof hasNothingToSend>[1];
  } = {},
): ChatCompletionValidationResult {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body is required' };
  }

  const request = body as Record<string, unknown>;
  const includeError = validateChatIncludes(request.include);
  if (includeError) return { valid: false, error: includeError };

  if (!request.model || typeof request.model !== 'string') {
    return { valid: false, error: 'model (agent_id) is required' };
  }

  if (!request.messages || !Array.isArray(request.messages)) {
    return { valid: false, error: 'messages array is required' };
  }

  if (request.messages.length === 0) {
    return { valid: false, error: 'messages array cannot be empty' };
  }

  if (request.store !== undefined && typeof request.store !== 'boolean')
    return { valid: false, error: 'store must be a boolean' };

  if (request.store === true && request.messages.length > MAX_STORED_CHAT_INPUTS) {
    return {
      valid: false,
      error: `store:true supports at most ${MAX_STORED_CHAT_INPUTS} input messages`,
    };
  }

  // Validate each message has role and content
  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i] as Record<string, unknown>;
    if (!msg || typeof msg.role !== 'string' || !msg.role) {
      return { valid: false, error: `messages[${i}].role is required` };
    }
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(msg.role)) {
      return {
        valid: false,
        error: `messages[${i}].role must be one of: system, developer, user, assistant, tool`,
      };
    }
    const validEmptyContent =
      msg.role === 'assistant' &&
      (msg.content === null ||
        (msg.content === undefined && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0));
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content) && !validEmptyContent) {
      return {
        valid: false,
        error: `messages[${i}].content must be a string or an array of content parts`,
      };
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          !part ||
          typeof part !== 'object' ||
          typeof part.type !== 'string' ||
          (part.type === 'text' && typeof part.text !== 'string') ||
          (part.type === 'refusal' &&
            (msg.role !== 'assistant' || typeof part.refusal !== 'string'))
        ) {
          return { valid: false, error: `messages[${i}].content contains an invalid content part` };
        }
      }
    }
    const toolCalls = msg.tool_calls;
    if (toolCalls === undefined) {
      continue;
    }
    if (!Array.isArray(toolCalls)) {
      return { valid: false, error: `messages[${i}].tool_calls must be an array` };
    }
    for (let callIndex = 0; callIndex < toolCalls.length; callIndex++) {
      const toolCall = toolCalls[callIndex];
      if (toolCall == null || typeof toolCall !== 'object') {
        continue;
      }
      const toolFunction = (toolCall as Record<string, unknown>).function;
      if (toolFunction == null || typeof toolFunction !== 'object') {
        continue;
      }
      const args = (toolFunction as Record<string, unknown>).arguments;
      if (args !== undefined && typeof args !== 'string') {
        return {
          valid: false,
          error: `messages[${i}].tool_calls[${callIndex}].function.arguments must be a string`,
        };
      }
    }
  }

  const parameterError = describeInvalidParameter(request, {
    limits: ['max_completion_tokens', 'max_tokens'],
    effort: { name: 'reasoning_effort', value: request.reasoning_effort },
  });
  if (parameterError) return { valid: false, error: parameterError };

  const history = readChatToolHistory(request.messages as ChatMessage[]);
  if (typeof history === 'string') return { valid: false, error: history };

  if (request.conversation_id !== undefined && typeof request.conversation_id !== 'string') {
    return { valid: false, error: 'conversation_id must be a string' };
  }
  // The mounted route enforces the owner's persisted decision. Other callers lack that admission.
  if (
    !admitsWorkspaceDecisions &&
    (request.code_environment_mode !== undefined || request.code_workspaces !== undefined)
  ) {
    return {
      valid: false,
      error:
        'code_environment_mode and code_workspaces are not supported by this service because it cannot enforce a persisted conversation decision',
    };
  }
  const decisionError = describeInvalidCodeDecision(request);
  if (decisionError) return { valid: false, error: decisionError };

  if (request.parent_message_id !== undefined && typeof request.parent_message_id !== 'string') {
    return { valid: false, error: 'parent_message_id must be a string' };
  }
  /** The web chat applies the same rule to this id. */
  if (request.parent_message_id !== undefined && /[\r\n\0]/.test(request.parent_message_id)) {
    return { valid: false, error: 'parent_message_id must not contain line breaks' };
  }

  if (!invokesSkill(request) && hasNothingToSend(request.messages as ChatMessage[], agent)) {
    return { valid: false, error: NOTHING_TO_SEND_MESSAGE };
  }

  return { valid: true, request: request as unknown as ChatCompletionRequest };
}

/**
 * Build a non-streaming response from aggregated content
 */
export function buildNonStreamingResponse(
  context: OpenAIResponseContext,
  text: string,
  reasoning: string,
  toolCalls: Map<number, ToolCall>,
  usage: CompletionUsage,
  /** True when the map contains only accepted client-owned calls, not legacy run-step history. */
  acceptedToolCallsOnly = false,
  results?: ServerToolResultFields,
  /** Why the text ends, for an answer that calls no tool. */
  textFinish: ChatCompletionChoice['finish_reason'] = 'stop',
): ChatCompletionResponse {
  const toolCallsArray = Array.from(toolCalls.values());
  const finishReason =
    toolCallsArray.length > 0 && (acceptedToolCallsOnly || !text) ? 'tool_calls' : textFinish;

  return {
    id: context.requestId,
    object: 'chat.completion',
    created: context.created,
    model: context.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text || null,
          ...results,
          ...(reasoning && { reasoning }),
          ...(toolCallsArray.length > 0 && { tool_calls: toolCallsArray }),
        },
        finish_reason: finishReason,
      },
    ],
    usage,
    ...(context.mcp != null && { mcp: context.mcp }),
    ...(context.refusedCalls && { refused_calls: context.refusedCalls }),
  };
}

function rejectChatCompletionOutputProtection(
  res: ServerResponse,
  config?: AssistantConfig,
): boolean {
  if (!requiresAssistantProtection(config)) return false;

  const toolText = config?.config?.outputProtection?.toolText != null;
  sendErrorResponse(
    res,
    400,
    toolText
      ? 'Tool output protection is not supported on this endpoint.'
      : 'Assistant reply protection is not supported on this endpoint.',
    'invalid_request_error',
    toolText ? ErrorTypes.TOOL_OUTPUT_UNSUPPORTED : ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED,
  );
  return true;
}

export const admitChatCompletionOutputProtection: RequestHandler = (req, res, next) => {
  const { config } = req as Request & { config?: AssistantConfig };
  if (!rejectChatCompletionOutputProtection(res, config)) next();
};

type ChatCompletionController = (
  req: Request & { config?: AssistantConfig },
  res: ServerResponse,
) => Promise<void>;

export function withChatCompletionOutputAdmission(
  controller: ChatCompletionController,
): ChatCompletionController {
  return async (req, res) => {
    if (rejectChatCompletionOutputProtection(res, req.config)) return;
    await controller(req, res);
  };
}

/**
 * List available agents/models
 *
 * This provides a /v1/models compatible endpoint that lists available agents.
 */
export async function listAgentModels(
  _req: Request,
  res: ServerResponse,
  deps: { getAgents: (params: Record<string, unknown>) => Promise<Agent[]> },
): Promise<void> {
  try {
    const agents = await deps.getAgents({});

    const models = agents.map((agent) => ({
      id: agent.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'librechat',
      permission: [],
      root: agent.id,
      parent: null,
      // Extensions
      name: agent.name,
      provider: agent.provider,
    }));

    res.json({
      object: 'list',
      data: models,
    });
  } catch (error) {
    logger.error(`[listAgentModels]: ${getSafeErrorText(error)}`);
    sendErrorResponse(res, 500, 'Failed to list models', 'server_error');
  }
}
