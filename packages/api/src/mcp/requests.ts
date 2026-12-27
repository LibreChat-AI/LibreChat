import {
  CallToolResultSchema,
  ReadResourceResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { ClientRequest } from '@modelcontextprotocol/sdk/types.js';

/** What a connection may be asked to send to its server, and how each answer is read. */
export const RESULTS: {
  'tools/call': typeof CallToolResultSchema;
  'resources/read': typeof ReadResourceResultSchema;
  'resources/list': typeof ListResourcesResultSchema;
  'resources/templates/list': typeof ListResourceTemplatesResultSchema;
} = {
  'tools/call': CallToolResultSchema,
  'resources/read': ReadResourceResultSchema,
  'resources/list': ListResourcesResultSchema,
  'resources/templates/list': ListResourceTemplatesResultSchema,
};

export type MCPMethod = keyof typeof RESULTS;

export interface MCPRequest<M extends MCPMethod> {
  method: M;
  params: Extract<ClientRequest, { method: M }>['params'];
}

export type MCPResult<M extends MCPMethod> = SchemaOutput<(typeof RESULTS)[M]>;
