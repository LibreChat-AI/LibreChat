import {
  EmptyResultSchema,
  CallToolResultSchema,
  ListToolsResultSchema,
  ListPromptsResultSchema,
  ReadResourceResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ClientRequest } from '@modelcontextprotocol/sdk/types.js';
import type { StandardSchemaV1 } from '@modelcontextprotocol/client';

/** What a connection may be asked to send to its server, and how each answer is read. */
export const RESULTS: {
  ping: typeof EmptyResultSchema;
  'tools/list': typeof ListToolsResultSchema;
  'tools/call': typeof CallToolResultSchema;
  'resources/read': typeof ReadResourceResultSchema;
  'prompts/list': typeof ListPromptsResultSchema;
  'resources/list': typeof ListResourcesResultSchema;
  'resources/templates/list': typeof ListResourceTemplatesResultSchema;
} = {
  ping: EmptyResultSchema,
  'tools/list': ListToolsResultSchema,
  'tools/call': CallToolResultSchema,
  'resources/read': ReadResourceResultSchema,
  'prompts/list': ListPromptsResultSchema,
  'resources/list': ListResourcesResultSchema,
  'resources/templates/list': ListResourceTemplatesResultSchema,
};

export type MCPMethod = keyof typeof RESULTS;

export interface MCPRequest<M extends MCPMethod> {
  method: M;
  params: Extract<ClientRequest, { method: M }>['params'];
}

export type MCPResult<M extends MCPMethod> = StandardSchemaV1.InferOutput<(typeof RESULTS)[M]>;
