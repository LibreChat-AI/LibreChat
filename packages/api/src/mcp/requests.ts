import { z } from 'zod';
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `true` and `false` are schemas too. These objects say the same. */
const toSchemaObject = (schema: unknown): unknown => {
  if (schema === true) return {};
  return schema === false ? { not: {} } : schema;
};

// The SDK checks tool inputs before it passes the list to NEW_RESULTS.
export function normalizeToolInputs(result: unknown): void {
  if (!isRecord(result) || !Array.isArray(result.tools)) return;
  for (const tool of result.tools) {
    if (
      isRecord(tool) &&
      isRecord(tool.inputSchema) &&
      Object.keys(tool.inputSchema).length === 0
    ) {
      tool.inputSchema.type = 'object';
    }
  }
}

function simplifySchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const { properties } = schema;
  return {
    ...schema,
    ...(isRecord(properties) && {
      properties: Object.fromEntries(
        Object.entries(properties).map(([name, value]) => [name, toSchemaObject(value)]),
      ),
    }),
  };
}

function simplifyTool(tool: unknown): unknown {
  if (!isRecord(tool)) return tool;
  const { inputSchema, outputSchema, ...rest } = tool;
  return {
    ...rest,
    ...(isRecord(outputSchema) &&
      outputSchema.type === 'object' && {
        outputSchema: simplifySchema(outputSchema),
      }),
    inputSchema: simplifySchema(inputSchema),
  };
}

const simplifyTools = (result: unknown): unknown =>
  isRecord(result) && Array.isArray(result.tools)
    ? { ...result, tools: result.tools.map(simplifyTool) }
    : result;

/** An answer that is no object goes on as text, unless the server has written it as text itself. */
function simplifyAnswer(result: unknown): unknown {
  if (!isRecord(result) || isRecord(result.structuredContent)) return result;
  const { structuredContent, ...rest } = result;
  const hasContent = Array.isArray(rest.content) && rest.content.length > 0;
  if (structuredContent === undefined || hasContent) return rest;
  return {
    ...rest,
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
  };
}

/**
 * Since revision 2026-07-28 a tool may describe its arguments with all of JSON Schema and answer
 * with any JSON. Both are brought into the form that the schemas above ask for, which would refuse
 * the whole list for one such tool.
 */
export const NEW_RESULTS: Omit<typeof RESULTS, 'tools/list' | 'tools/call'> & {
  'tools/list': z.ZodType<z.output<typeof ListToolsResultSchema>>;
  'tools/call': z.ZodType<z.output<typeof CallToolResultSchema>>;
} = {
  ...RESULTS,
  'tools/list': z.preprocess(simplifyTools, ListToolsResultSchema),
  'tools/call': z.preprocess(simplifyAnswer, CallToolResultSchema),
};

export type MCPMethod = keyof typeof RESULTS;

export interface MCPRequest<M extends MCPMethod> {
  method: M;
  params: Extract<ClientRequest, { method: M }>['params'];
}

export type MCPResult<M extends MCPMethod> = StandardSchemaV1.InferOutput<(typeof RESULTS)[M]>;

export const isToolCall = (request: {
  method: MCPMethod;
  params?: unknown;
}): request is MCPRequest<'tools/call'> => request.method === 'tools/call';
