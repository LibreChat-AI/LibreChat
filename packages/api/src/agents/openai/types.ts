/**
 * OpenAI-compatible types for the agent chat completions API.
 * These types follow the OpenAI API spec for /v1/chat/completions.
 *
 * Note: This API uses agent_id as the "model" parameter per OpenAI spec.
 * In the future, this will be extended to support the Responses API.
 */

import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { RefusedCall } from '../hitl/refusals';

/**
 * Content part types for OpenAI format
 */
export type OpenAITextContentPart = {
  type: 'text';
  text: string;
};

export type OpenAIImageContentPart = {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
};

export type OpenAIRefusalContentPart = {
  type: 'refusal';
  refusal: string;
};

export type OpenAIFileContentPart = {
  type: 'file';
  file: { file_id?: string; file_data?: string; filename?: string };
};

export type OpenAIContentPart =
  | OpenAITextContentPart
  | OpenAIImageContentPart
  | OpenAIFileContentPart
  | OpenAIRefusalContentPart;

/**
 * Tool call in OpenAI format
 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * OpenAI chat message format
 */
export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** What the model thought before it called tools, sent back by the caller (`sentReasoning.ts`). */
  reasoning_content?: string | null;
  reasoning?: string | null;
}

export interface ConvertedChatMessage {
  role: Exclude<ChatMessage['role'], 'developer'>;
  content: string | unknown[];
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

/**
 * OpenAI chat completion request
 */
export interface ChatCompletionRequest {
  /** Persist this completed turn in the authenticated owner’s history. */
  store?: boolean;
  /** LibreChat extension: observe completed server tools without requesting client execution. */
  include?: 'server_tool_results'[];
  /** The person's IANA time zone, for the dates the agent is told (LibreChat extension). */
  timezone?: string;
  /** Keeps the person's memories out of this run, for reading and writing (LibreChat extension). */
  memory?: 'none';
  /** The caller draws `visual` blocks, so the agent may write them (LibreChat extension). */
  visuals?: boolean;
  /** Agent ID to invoke (maps to model in OpenAI spec) */
  model: string;
  /** Conversation messages */
  messages: ChatMessage[];
  /** Whether to stream the response */
  stream?: boolean;
  /** The older name of `max_completion_tokens`; the lower one counts when both are sent. */
  max_tokens?: number | null;
  /** The most tokens the model may write in one call */
  max_completion_tokens?: number | null;
  /** How much the model reasons, in place of the agent's own level */
  reasoning_effort?: string | null;
  /** Temperature for sampling */
  temperature?: number | null;
  /** Top-p sampling */
  top_p?: number | null;
  /** Frequency penalty */
  frequency_penalty?: number | null;
  /** Presence penalty */
  presence_penalty?: number | null;
  /** Stop sequences */
  stop?: string | string[];
  /** User identifier */
  user?: string;
  /** Conversation ID (LibreChat extension) */
  conversation_id?: string;
  /** Parent message ID (LibreChat extension) */
  parent_message_id?: string;
}

/**
 * Token usage information
 */
export interface CompletionUsageTotals {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface CompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Detailed breakdown of output tokens (OpenRouter/OpenAI convention) */
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
  /** LibreChat extension for parent, handoff, and summarization model calls. */
  primary?: CompletionUsageTotals;
  /** LibreChat extension for isolated subagent child model calls. */
  subagent?: CompletionUsageTotals;
}

/** A completed server execution, distinct from an actionable client tool_call. */
export interface ServerToolResult {
  call_id: string;
  name: string;
  arguments: string;
  output: string;
}

export interface ServerToolResultFields {
  tool_results: ServerToolResult[];
  /** Projection budget exhausted: these records are not a complete audit log. */
  tool_results_incomplete?: true;
}

/**
 * Non-streaming choice
 */
export interface ChatCompletionChoice {
  index: number;
  message: {
    role: 'assistant';
    content: string | null;
    /** Reasoning/thinking content (OpenRouter convention) */
    reasoning?: string | null;
    tool_results?: ServerToolResult[];
    tool_results_incomplete?: true;
    tool_calls?: ToolCall[];
  };
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
}

/**
 * Non-streaming response
 */
export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: CompletionUsage;
  /** MCP servers the agent selected that did not load, which the run went without. */
  mcp?: ScheduleMCPOutcome[];
  /** Tool calls that did not run, because nobody could approve them or a rule forbids them. */
  refused_calls?: RefusedCall[];
}

/**
 * Streaming choice delta
 * Note: `reasoning` field follows OpenRouter convention for streaming reasoning/thinking content
 */
export interface ChatCompletionChunkChoice {
  index: number;
  delta: {
    role?: 'assistant';
    content?: string | null;
    /** Reasoning/thinking content (OpenRouter convention) */
    reasoning?: string | null;
    tool_results?: Array<ServerToolResult & { index: number }>;
    tool_results_incomplete?: true;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: 'function';
      function?: {
        name?: string;
        arguments?: string;
      };
    }>;
  };
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
}

/**
 * Streaming response chunk
 */
export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: ChatCompletionChunkChoice[];
  /** Final chunk may include usage */
  usage?: CompletionUsage;
  /**
   * On the first chunk: MCP servers the agent selected that did not load. Again on the last one,
   * in full, when a subagent that loaded during the run added to them.
   */
  mcp?: ScheduleMCPOutcome[];
  /** On the last chunk: see `ChatCompletionResponse`. */
  refused_calls?: RefusedCall[];
}

/**
 * Context for building OpenAI responses
 */
export interface OpenAIResponseContext {
  /** Request ID for the chat completion */
  requestId: string;
  /** Model/agent ID */
  model: string;
  /** Created timestamp */
  created: number;
  /** MCP servers the run went without, reported on its first (or last) chunk or its response. */
  mcp?: ScheduleMCPOutcome[];
  /** The calls the run refused, known once it has ended. */
  refusedCalls?: RefusedCall[];
}

/**
 * Error response in OpenAI format
 */
export interface OpenAIErrorResponse {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
  /** For a run refused because an MCP server it needs did not load: each server's state. */
  mcp?: ScheduleMCPOutcome[];
}
