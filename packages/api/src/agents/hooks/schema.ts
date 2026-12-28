import { z } from 'zod';
import { MAX_PATTERN_LENGTH } from '@librechat/agents';
import { pluginGuardFailureSchema } from 'librechat-data-provider';
import type { PluginGuardFailure } from 'librechat-data-provider';

const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_COMMAND_LENGTH = 32_768;
const MAX_HANDLER_TYPE_LENGTH = 64;
const MAX_STATUS_MESSAGE_LENGTH = 500;
const MAX_EVENT_NAME_LENGTH = 80;
const MAX_GROUPS_PER_EVENT = 128;
const MAX_HANDLERS_PER_GROUP = 32;
const MAX_TOTAL_HANDLERS = 512;
const MAX_TIMEOUT_SECONDS = 3_600;
const MAX_COMMAND_ARGS = 256;
const MAX_HTTP_HEADERS = 256;

export interface PluginHookHandler {
  type: string;
  command?: string;
  commandWindows?: string;
  args?: string[];
  shell?: 'bash' | 'powershell';
  url?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  server?: string;
  tool?: string;
  input?: Record<string, unknown>;
  prompt?: string;
  model?: string;
  timeout?: number;
  /** LibreChat's own: the least a `PreToolUse` handler demands for a call it could not judge. */
  onFailure?: PluginGuardFailure;
  statusMessage?: string;
  if?: string;
  once?: boolean;
  continueOnBlock?: boolean;
  async?: boolean;
  asyncRewake?: boolean;
  rewakeMessage?: string;
  rewakeSummary?: string;
}

export interface PluginHookGroup {
  matcher?: string;
  if?: string;
  hooks: PluginHookHandler[];
}

export interface PluginHooksDocument {
  $schema?: string;
  description?: string;
  hooks: Record<string, PluginHookGroup[]>;
}

export const pluginHookHandlerSchema: z.ZodType<PluginHookHandler> = z
  .object({
    type: z.string().trim().min(1).max(MAX_HANDLER_TYPE_LENGTH),
    command: z.string().min(1).max(MAX_COMMAND_LENGTH).optional(),
    commandWindows: z.string().min(1).max(MAX_COMMAND_LENGTH).optional(),
    args: z.array(z.string().max(MAX_COMMAND_LENGTH)).max(MAX_COMMAND_ARGS).optional(),
    shell: z.enum(['bash', 'powershell']).optional(),
    url: z.string().trim().min(1).max(MAX_COMMAND_LENGTH).optional(),
    headers: z
      .record(
        z.string().trim().min(1).max(MAX_STATUS_MESSAGE_LENGTH),
        z.string().max(MAX_COMMAND_LENGTH),
      )
      .refine((headers) => Object.keys(headers).length <= MAX_HTTP_HEADERS, {
        message: `HTTP hooks may declare at most ${MAX_HTTP_HEADERS} headers`,
      })
      .optional(),
    allowedEnvVars: z
      .array(z.string().trim().min(1).max(MAX_STATUS_MESSAGE_LENGTH))
      .max(MAX_COMMAND_ARGS)
      .optional(),
    server: z.string().trim().min(1).max(MAX_STATUS_MESSAGE_LENGTH).optional(),
    tool: z.string().trim().min(1).max(MAX_STATUS_MESSAGE_LENGTH).optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    prompt: z.string().min(1).max(MAX_COMMAND_LENGTH).optional(),
    model: z.string().trim().min(1).max(MAX_STATUS_MESSAGE_LENGTH).optional(),
    onFailure: pluginGuardFailureSchema.optional(),
    timeout: z.number().int().positive().max(MAX_TIMEOUT_SECONDS).optional(),
    statusMessage: z.string().max(MAX_STATUS_MESSAGE_LENGTH).optional(),
    if: z.string().trim().min(1).max(MAX_COMMAND_LENGTH).optional(),
    once: z.boolean().optional(),
    continueOnBlock: z.boolean().optional(),
    async: z.boolean().optional(),
    asyncRewake: z.boolean().optional(),
    rewakeMessage: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
    rewakeSummary: z.string().max(MAX_STATUS_MESSAGE_LENGTH).optional(),
  })
  .strict()
  .superRefine((handler, context) => {
    if (handler.type === 'command' && !handler.command?.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['command'],
        message: 'Command hooks require a non-empty command',
      });
    }
    if (handler.type === 'prompt' && !handler.prompt?.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: 'Prompt hooks require a non-empty prompt',
      });
    }
    if (handler.type === 'agent' && !handler.prompt?.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: 'Agent hooks require a non-empty prompt',
      });
    }
    if (handler.type === 'http' && !handler.url) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: 'HTTP hooks require a non-empty URL',
      });
    }
    if (handler.type === 'mcp_tool' && !handler.server) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['server'],
        message: 'MCP tool hooks require a non-empty server',
      });
    }
    if (handler.type === 'mcp_tool' && !handler.tool) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tool'],
        message: 'MCP tool hooks require a non-empty tool',
      });
    }
  });

const groupSchema = z
  .object({
    matcher: z.string().trim().max(MAX_PATTERN_LENGTH).optional(),
    /** Retained for older hook bundles; current Claude plugins declare `if` per handler. */
    if: z.string().trim().min(1).max(MAX_COMMAND_LENGTH).optional(),
    hooks: z.array(z.unknown()).min(1).max(MAX_HANDLERS_PER_GROUP),
  })
  .strict();

const eventNameSchema = z.string().trim().min(1).max(MAX_EVENT_NAME_LENGTH);
const groupsSchema = z.array(z.unknown()).min(1).max(MAX_GROUPS_PER_EVENT);

const documentSchema = z
  .object({
    $schema: z.string().trim().min(1).max(MAX_COMMAND_LENGTH).optional(),
    description: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
    hooks: z.record(z.string(), z.unknown()),
  })
  .strict();

export interface PluginHookValidationIssue {
  path: string;
  message: string;
}

/** `issues` name what was left out of a document that is otherwise usable. */
export type PluginHooksParseResult =
  | { success: true; document: PluginHooksDocument; issues: PluginHookValidationIssue[] }
  | { success: false; issues: PluginHookValidationIssue[] };

/**
 * Parse Claude's plugin-specific `{"hooks": {...}}` wrapper. A handler that cannot be read is left
 * out and reported, so that it does not take the plugin's other hooks with it.
 */
export function parsePluginHooks(input: unknown): PluginHooksParseResult {
  const issues: PluginHookValidationIssue[] = [];
  const read = <T>(schema: z.ZodType<T>, value: unknown, at: PropertyKey[]): T | undefined => {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
    for (const { path, message } of parsed.error.issues) {
      issues.push({ path: [...at, ...path].join('.'), message });
    }
    return undefined;
  };

  const wrapper = read(documentSchema, input, []);
  if (wrapper === undefined) {
    return { success: false, issues };
  }

  let total = 0;
  /** A package chooses these names, `constructor` included. */
  const hooks = new Map<string, PluginHookGroup[]>();
  for (const [name, value] of Object.entries(wrapper.hooks)) {
    const at = ['hooks', name];
    const event = read(eventNameSchema, name, at);
    const groups = read(groupsSchema, value, at) ?? [];
    const kept: PluginHookGroup[] = [];
    for (const [index, entry] of groups.entries()) {
      const group = read(groupSchema, entry, [...at, index]);
      if (group === undefined) {
        continue;
      }
      total += group.hooks.length;
      if (total > MAX_TOTAL_HANDLERS) {
        issues.push({
          path: 'hooks',
          message: `Hook documents may declare at most ${MAX_TOTAL_HANDLERS} handlers`,
        });
        return { success: false, issues };
      }
      const handlers = group.hooks.flatMap(
        (handler, position) =>
          read(pluginHookHandlerSchema, handler, [...at, index, 'hooks', position]) ?? [],
      );
      if (handlers.length > 0) {
        kept.push({ ...group, hooks: handlers });
      }
    }
    if (event !== undefined && kept.length > 0) {
      hooks.set(event, [...(hooks.get(event) ?? []), ...kept]);
    }
  }

  if (issues.length > 0 && hooks.size === 0) {
    return { success: false, issues };
  }
  return { success: true, document: { ...wrapper, hooks: Object.fromEntries(hooks) }, issues };
}
