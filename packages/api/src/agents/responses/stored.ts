import { z } from 'zod';
import { ContentTypes } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { Response, ResponseAccounting, OutputItem, FunctionCallItem } from './types';
import type { StoredResponseMessage, StoredResponseOutputLayout } from './persistence';
import {
  createResponseContext,
  buildAggregatedResponse,
  createResponseAggregator,
  sendResponsesErrorResponse,
} from './service';
import { citationReceipt, responseTextHash } from './annotations';
import { createResponseAccountingCollector } from './accounting';
import { getSafeErrorMetadata } from '~/utils/errors';
import { selectStoredResponse } from './persistence';

const count = z.number().int().nonnegative().safe();
const totals = z.object({ input_tokens: count, output_tokens: count, total_tokens: count });
const accounting: z.ZodType<ResponseAccounting> = z.object({
  status: z.enum(['available', 'unavailable']),
  currency: z.literal('USD'),
  amount: z.string().optional(),
  basis: z.enum(['provider_reported', 'application_billing']).optional(),
  coverage: z.enum(['complete', 'partial', 'none']),
  reason: z.enum([
    'priced',
    'pricing_unavailable',
    'usage_unavailable',
    'partial_coverage',
    'mixed_bases',
    'conflicting_usage',
  ]),
  calls: z.array(
    z.object({
      provider: z.string().optional(),
      model: z.string().optional(),
      modelSource: z.enum(['provider_reported', 'runtime_reported', 'configured', 'unknown']),
      usageType: z.enum([
        'message',
        'summarization',
        'subagent',
        'sequential',
        'activity-label',
        'activity-phase',
        'reasoning-label',
      ]),
      inputTokens: count,
      outputTokens: count,
      cacheReadTokens: count,
      cacheWriteTokens: count,
      amount: z.string().optional(),
      basis: z.enum(['provider_reported', 'application_billing']).optional(),
      reason: z.enum(['priced', 'pricing_unavailable', 'usage_unavailable', 'invalid_usage']),
    }),
  ),
});
const responseTools = z.array(
  z.object({
    type: z.literal('function'),
    name: z.string(),
    description: z.string().nullable(),
    parameters: z.record(z.string(), z.unknown()),
    strict: z.literal(false),
  }),
);

function readTools(json?: string) {
  if (!json) return [];
  try {
    const result = responseTools.safeParse(JSON.parse(json));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}
const receiptSchema = z.object({
  toolsJson: z.string().optional().catch(undefined),
  incompleteDetails: z
    .object({ reason: z.enum(['max_output_tokens', 'max_tool_calls', 'content_filter', 'other']) })
    .optional()
    .catch(undefined),
  status: z
    .enum(['queued', 'in_progress', 'completed', 'failed', 'incomplete', 'cancelled'])
    .optional(),
  background: z.boolean().optional(),
  error: z
    .object({
      type: z.enum([
        'server_error',
        'invalid_request',
        'not_found',
        'model_error',
        'too_many_requests',
      ]),
      code: z.string().optional(),
      message: z.string(),
      param: z.string().optional(),
    })
    .nullable()
    .optional(),
  accounting: accounting.optional(),
  usage: totals
    .extend({
      input_tokens_details: z.object({ cached_tokens: count }),
      output_tokens_details: z.object({ reasoning_tokens: count }),
      primary: totals.optional(),
      subagent: totals.optional(),
    })
    .nullable(),
  outputLayout: z
    .array(
      z.object({
        id: z.string(),
        type: z.enum(['message', 'function_call', 'function_call_output', 'reasoning']),
        privateReasoning: z.boolean().optional(),
        encryptedContent: z.string().max(1024000).optional(),
        callId: z.string().optional(),
        textParts: count.optional(),
        citations: z.unknown().optional(),
      }),
    )
    .optional(),
  previousResponseId: z.string().nullable(),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
});
const backgroundReceiptSchema = z.object({ background: z.literal(true) });
const pendingReceipt = z.object({
  status: z.literal('completed'),
  outputLayout: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      callId: z.string().optional(),
      pendingClientTool: z.boolean().optional(),
    }),
  ),
});
const textPart = z.object({ type: z.literal(ContentTypes.TEXT), text: z.string() });
const toolPart = z.object({
  type: z.literal(ContentTypes.TOOL_CALL),
  tool_call: z.object({
    id: z.string().min(1),
    name: z.unknown(),
    args: z.unknown().optional(),
    output: z.unknown().optional(),
    clientToolCall: z.unknown().optional(),
  }),
});

interface SavedMessage extends StoredResponseMessage {
  content?: unknown[];
  metadata?: Record<string, unknown>;
  model?: string;
  tokenCount?: number;
}
interface SavedConversation {
  createdAt?: Date | string;
  updatedAt?: Date | string;
  agent_id?: string;
  model?: string;
}

function isBackgroundMessage(message: SavedMessage): boolean {
  return backgroundReceiptSchema.safeParse(message.metadata?.responseReceipt).success;
}
export interface StoredForegroundResponseDependencies {
  getMessage: (query: { user: string; messageId: string }) => Promise<SavedMessage | null>;
  getConvo: (userId: string, conversationId: string) => Promise<SavedConversation | null>;
  getMessages: (query: { user: string; conversationId: string }) => Promise<SavedMessage[] | null>;
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
}

/** Project canonical message content rather than retaining an unredacted duplicate response body. */
function output(
  message: SavedMessage,
  pending: ReadonlySet<string>,
  interrupted?: { calls: Set<string>; names: Set<string> },
): OutputItem[] {
  const items: OutputItem[] = [];
  for (const [index, part] of (message.content ?? []).entries()) {
    const text = textPart.safeParse(part);
    if (text.success) {
      items.push({
        type: 'message',
        id: `msg_${message.messageId}_${index}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: text.data.text, annotations: [], logprobs: [] }],
      });
      continue;
    }
    const parsed = toolPart.safeParse(part);
    if (!parsed.success) continue;
    const call = parsed.data.tool_call;
    if (typeof call.name !== 'string') continue;
    if (
      call.output == null &&
      !pending.has(call.id) &&
      !(interrupted?.calls.has(call.id) && interrupted.names.has(call.name))
    )
      continue;
    items.push({
      type: 'function_call',
      id: `fc_${message.messageId}_${index}`,
      call_id: call.id,
      name: call.name,
      arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
      status: 'completed',
    });
    if (call.output == null) continue;
    items.push({
      type: 'function_call_output',
      id: `fco_${message.messageId}_${index}`,
      call_id: call.id,
      output: typeof call.output === 'string' ? call.output : JSON.stringify(call.output),
      status: 'completed',
    });
  }
  if (!items.length && message.text)
    items.push({
      type: 'message',
      id: `msg_${message.messageId}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: message.text, annotations: [], logprobs: [] }],
    });
  return items;
}

/** Only server-written terminal receipts can identify a resumable caller-tool batch. */
export function storedClientToolCalls(message: SavedMessage): FunctionCallItem[] | null {
  if (message.isCreatedByUser || message.isUserSubmitted) return [];
  const receipt = pendingReceipt.safeParse(message.metadata?.responseReceipt);
  if (!receipt.success) return [];
  if (!receipt.data.outputLayout.some((entry) => entry.pendingClientTool)) return [];
  const pending = new Map<string, string>();
  const ids = new Map<string, number>();
  const callIds = new Map<string, number>();
  for (const entry of receipt.data.outputLayout) {
    ids.set(entry.id, (ids.get(entry.id) ?? 0) + 1);
    if (entry.callId) callIds.set(entry.callId, (callIds.get(entry.callId) ?? 0) + 1);
    if (!entry.pendingClientTool) continue;
    if (entry.type !== 'function_call' || !entry.callId || !entry.id || pending.has(entry.callId))
      return null;
    pending.set(entry.callId, entry.id);
  }
  if (pending.size === 0) return [];
  const calls = new Map<string, FunctionCallItem>();
  for (const part of message.content ?? []) {
    const parsed = toolPart.safeParse(part);
    if (!parsed.success) continue;
    const call = parsed.data.tool_call;
    const id = pending.get(call.id);
    if (id == null) {
      if (call.clientToolCall === true && call.output == null) return null;
      continue;
    }
    if (
      ids.get(id) !== 1 ||
      callIds.get(call.id) !== 1 ||
      calls.has(call.id) ||
      call.clientToolCall !== true ||
      call.output != null ||
      typeof call.name !== 'string' ||
      !call.name ||
      typeof call.args !== 'string'
    )
      return null;
    calls.set(call.id, {
      type: 'function_call',
      id,
      call_id: call.id,
      name: call.name,
      arguments: call.args,
      status: 'completed',
    });
  }
  if (calls.size !== pending.size) return null;
  return [...pending.keys()].map((id) => calls.get(id)!);
}

/** Identity/layout receipts contain no output text; content still comes from the privacy projection. */
function restoreOutputIdentity(
  items: OutputItem[],
  layout?: Array<Omit<StoredResponseOutputLayout, 'citations'> & { citations?: unknown }>,
): OutputItem[] {
  if (!layout) return items;
  const tools = new Map(
    items.flatMap((item) =>
      item.type === 'function_call' || item.type === 'function_call_output'
        ? [[`${item.type}:${item.call_id}`, item] as const]
        : [],
    ),
  );
  const texts = items.filter((item) => item.type === 'message');
  const consumed = new Set<string>();
  const output: OutputItem[] = [];
  let textIndex = 0;
  for (const entry of layout) {
    if (entry.type === 'reasoning') {
      if (entry.encryptedContent?.startsWith('lc_reason_1.') && !entry.privateReasoning)
        output.push({
          type: 'reasoning',
          id: entry.id,
          status: 'completed',
          summary: [],
          encrypted_content: entry.encryptedContent,
        });
      continue;
    }
    if (entry.type === 'message') {
      const count = entry.textParts ?? 1;
      const messages = texts.slice(textIndex, textIndex + count);
      textIndex += count;
      for (const message of messages) consumed.add(message.id);
      const content = messages.flatMap((message) => message.content);
      // A generated receipt can have at most one citation list for each canonical text part.
      // Check that shape before parsing untrusted lists or hashing the same text repeatedly.
      if (Array.isArray(entry.citations) && entry.citations.length <= content.length) {
        const seen = new Set<number>();
        for (const raw of entry.citations) {
          const index = raw?.part;
          if (!Number.isSafeInteger(index) || index < 0 || seen.has(index)) continue;
          const part = content[index];
          if (part?.type !== 'output_text') continue;
          seen.add(index);
          if (typeof raw.textHash !== 'string' || raw.textHash !== responseTextHash(part.text))
            continue;
          const parsed = citationReceipt.safeParse(raw);
          if (parsed.success) part.annotations = parsed.data.annotations;
        }
      }
      if (messages.length > 0 || count === 0)
        output.push({
          type: 'message',
          id: entry.id,
          role: 'assistant',
          status: 'completed',
          content,
        });
      continue;
    }
    const item = tools.get(`${entry.type}:${entry.callId}`);
    if (item) {
      output.push({ ...item, id: entry.id });
      consumed.add(item.id);
      tools.delete(`${entry.type}:${entry.callId}`);
    }
  }
  for (const item of items) if (!consumed.has(item.id)) output.push(item);
  return output;
}

/** Foreground-only response-ID and legacy conversation-ID reads remain owner/tenant scoped. */
export function createStoredForegroundResponseReader(
  deps: StoredForegroundResponseDependencies,
): RequestHandler {
  return async (req, res) => {
    const responseId = req.params.id;
    const userId =
      req.user && 'id' in req.user && typeof req.user.id === 'string' ? req.user.id : undefined;
    const missing = () =>
      sendResponsesErrorResponse(
        res,
        404,
        'Response not found.',
        'not_found',
        'response_not_found',
      );
    if (!responseId || !userId) return missing();
    try {
      const selected = responseId.startsWith('resp_')
        ? await deps.getMessage({ user: userId, messageId: responseId })
        : undefined;
      if (
        selected &&
        (selected.isCreatedByUser ||
          selected.isUserSubmitted ||
          !selected.conversationId ||
          isBackgroundMessage(selected))
      )
        return missing();
      const conversationId = selected?.conversationId ?? responseId;
      const [conversation, messages] = await Promise.all([
        deps.getConvo(userId, conversationId),
        selected ? Promise.resolve([selected]) : deps.getMessages({ user: userId, conversationId }),
      ]);
      const message = selectStoredResponse(messages ?? [], responseId, selected != null)[0];
      if (!conversation || !message || isBackgroundMessage(message)) return missing();
      const receipt = receiptSchema.safeParse(message.metadata?.responseReceipt);
      const context = createResponseContext(
        {
          model: message.model ?? conversation.agent_id ?? conversation.model ?? 'unknown',
          input: '',
        },
        message.messageId,
      );
      if (receipt.success) context.tools = readTools(receipt.data.toolsJson);
      context.stored = true;
      const response: Response = buildAggregatedResponse(context, createResponseAggregator());
      // An interrupted caller tool can be visible without becoming eligible for continuation.
      const interrupted =
        receipt.success && receipt.data.status === 'incomplete' && receipt.data.incompleteDetails
          ? {
              calls: new Set(
                receipt.data.outputLayout?.flatMap((item) =>
                  item.type === 'function_call' && item.callId ? [item.callId] : [],
                ),
              ),
              names: new Set(
                context.tools?.flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
              ),
            }
          : undefined;
      response.output = restoreOutputIdentity(
        output(
          message,
          new Set(storedClientToolCalls(message)?.map((call) => call.call_id)),
          interrupted,
        ),
        receipt.success ? receipt.data.outputLayout : undefined,
      );
      const legacyTokens = count.safeParse(message.tokenCount);
      response.usage = null;
      if (receipt.success) response.usage = receipt.data.usage;
      else if (legacyTokens.success) {
        response.usage = {
          input_tokens: 0,
          output_tokens: legacyTokens.data,
          total_tokens: legacyTokens.data,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        };
      }
      response.accounting =
        receipt.success && receipt.data.accounting
          ? receipt.data.accounting
          : createResponseAccountingCollector().snapshot();
      if (receipt.success) {
        response.status = receipt.data.status ?? response.status;
        response.incomplete_details = receipt.data.incompleteDetails ?? null;
        response.error = receipt.data.error ?? null;
      }
      response.previous_response_id = receipt.success ? receipt.data.previousResponseId : null;
      response.created_at = receipt.success
        ? receipt.data.createdAt
        : Math.floor(
            new Date(message.createdAt ?? conversation.createdAt ?? Date.now()).getTime() / 1000,
          );
      response.completed_at = receipt.success
        ? receipt.data.completedAt
        : Math.floor(new Date(conversation.updatedAt ?? Date.now()).getTime() / 1000);
      res.json(response);
    } catch (error) {
      deps.logger.error(
        '[Responses API] Error getting stored response',
        getSafeErrorMetadata(error),
      );
      sendResponsesErrorResponse(
        res,
        503,
        'Response storage is unavailable. Please try again.',
        'server_error',
        'response_storage_unavailable',
      );
    }
  };
}
