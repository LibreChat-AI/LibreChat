import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import { Constants, scheduleMCPOutcomeSchema } from 'librechat-data-provider';
import type { PluginNote } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { ChatMessage, ChatCompletionResponse, ToolCall, ServerToolResult } from './types';
import type { ConversationWriteContext } from '~/conversations/save';
import type { FindKeyAnswer } from '~/apiKeys/chats';
import type { UsageRecord } from '../meter';
import { requireResponseStorageWrite } from '../responses/foreground';
import { getConversationWriteContext } from '~/conversations/save';
import { buildResponseInputChain } from '../responses/persistence';
import { getLimitedKeyId } from '~/apiKeys/chats';
import { MAX_STORED_CHAT_INPUTS } from './limits';
import { sendErrorResponse } from './service';

const role = z.enum(['system', 'developer', 'user', 'assistant', 'tool']);
const layout = z.object({
  id: z.string(),
  role,
  shape: z.enum(['string', 'parts', 'null']),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
  refusals: z.array(z.number().int().nonnegative()).optional(),
});
const count = z.number().int().nonnegative();
const totals = z.object({ prompt_tokens: count, completion_tokens: count, total_tokens: count });
const usage = totals.extend({
  completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).optional(),
  primary: totals.optional(),
  subagent: totals.optional(),
});
const storedFilename = z.object({
  type: z.literal('file'),
  file: z.object({ filename: z.string().max(255) }),
});
const receipt = z.object({
  version: z.literal(1),
  publication: z.string().regex(/^[a-f0-9]{24}$/),
  target: z.string().regex(/^[a-f0-9]{24}$/),
  sealed: z.literal(true).optional(),
  created: z.number().int(),
  model: z.string(),
  finish: z.enum(['stop', 'length', 'tool_calls', 'content_filter']).nullable(),
  usage: usage.optional(),
  inputs: z.array(layout),
  results: z.boolean(),
  incomplete: z.boolean(),
  nullContent: z.boolean(),
  mcp: z.array(scheduleMCPOutcomeSchema).optional(),
  /** The API key that received the answer. */
  keyId: z.string().optional(),
});
export class ChatStorageError extends Error {
  constructor() {
    super('Chat completion storage is unavailable.');
    this.name = 'ChatStorageError';
  }
}
type Receipt = z.infer<typeof receipt>;
type InputLayout = z.infer<typeof layout>;
type Part =
  | { type: 'text'; text: string }
  | { type: 'think'; think: string }
  | { type: 'tool_call'; tool_call: { id: string; name: string; args: string; output?: string } };
interface MessageRow {
  _id?: unknown;
  user: string;
  tenantId?: string;
  messageId: string;
  conversationId: string;
  parentMessageId?: string;
  isCreatedByUser?: boolean;
  isUserSubmitted?: boolean;
  expiredAt?: Date;
  content?: Part[];
  text?: string;
  metadata?: UsageRecord;
  chatCompletionReceipt?: unknown;
  pluginContext?: PluginNote[];
}
type ChatReservation = { target: string; token: string; fresh: boolean; messageRefs: string[] };
interface WriteDeps {
  reserveChatPublication(
    user: string,
    conversationId: string,
    existing: boolean,
    inputCount: number,
  ): Promise<ChatReservation | null>;
  acknowledgeChatPublication(token: string): Promise<void>;
  renewChatPublication(token: string): Promise<boolean>;
  reconcileChatPublication(
    user: string,
    conversationId: string,
    publication: ChatReservation,
  ): Promise<boolean>;
  saveMessage(
    context: ConversationWriteContext,
    fields: Partial<MessageRow> & { sender: string; endpoint: string; model: string },
    metadata: {
      context: string;
      insertOnly: true;
      chatCompletionReceipt?: Record<string, unknown>;
      chatPublicationRow: string;
    },
  ): Promise<unknown>;
  saveConvo(
    context: ConversationWriteContext,
    fields: { conversationId: string; agent_id?: string; endpoint?: string; model?: string },
    options: {
      context: string;
      initialAgentId: string;
      noUpsert: boolean;
      chatPublication: ChatReservation;
      appendMessageIds: string[];
      omitMessages: true;
    },
  ): Promise<unknown>;
}
interface ReadDeps {
  getMessages(query: Record<string, unknown>, select?: string): Promise<MessageRow[] | null>;
  getConvo(
    user: string,
    conversationId: string,
    options?: {
      omitMessages: boolean;
      requiredMessageRef?: string;
      chatPublicationTarget?: string;
      requiredChatTicket?: string;
    },
  ): Promise<{ tenantId?: string; expiredAt?: Date } | null>;
}
function nativeCall(id: string, name: string, args: string, output?: string): Part {
  return {
    type: 'tool_call',
    tool_call: { id, name, args, ...(output !== undefined && { output }) },
  };
}
function attachmentLabel(part: unknown): string {
  const file = storedFilename.safeParse(part);
  if (!file.success || !/^[\p{L}\p{N} _().-]+$/u.test(file.data.file.filename))
    return '[Attachment]';
  return '[Attachment: ' + file.data.file.filename + ']';
}
function safeInput(message: ChatMessage): {
  content: Part[];
  shape: InputLayout['shape'];
  refusals: number[];
} {
  const content: Part[] = [];
  const refusals: number[] = [];
  let shape: InputLayout['shape'] = 'null';
  if (typeof message.content === 'string') {
    shape = 'string';
    content.push({ type: 'text', text: message.content });
  }
  if (Array.isArray(message.content)) {
    shape = 'parts';
    for (const part of message.content) {
      if (part.type === 'text') content.push({ type: 'text', text: part.text });
      else if (part.type === 'refusal') {
        refusals.push(content.length);
        content.push({ type: 'text', text: part.refusal });
      } else content.push({ type: 'text', text: attachmentLabel(part) });
    }
  }
  for (const call of message.tool_calls ?? [])
    if (
      call?.type === 'function' &&
      typeof call.id === 'string' &&
      typeof call.function?.name === 'string' &&
      typeof call.function.arguments === 'string'
    )
      content.push(nativeCall(call.id, call.function.name, call.function.arguments));
  return { content, shape, refusals };
}
function visibleText(parts: Part[]): string {
  return parts
    .flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('');
}

/** Readers require the canonical assistant's trusted receipt and its live, owned conversation. */
export async function saveStoredChatCompletion(
  req: Parameters<typeof getConversationWriteContext>[0],
  conversationId: string,
  input: (ChatMessage & { pluginContext?: PluginNote[] })[],
  response: ChatCompletionResponse,
  deps: WriteDeps,
  signal?: AbortSignal,
  keyId?: string,
  /** The context and the cost of the run. */
  record?: UsageRecord,
): Promise<void> {
  if (input.length > MAX_STORED_CHAT_INPUTS) throw new ChatStorageError();
  const context = getConversationWriteContext(req);
  const choice = response.choices[0];
  const assistant = choice.message;
  const chain = buildResponseInputChain(
    input.map((message) => ({ ...message, messageId: randomUUID() })),
    Constants.NO_PARENT,
  );
  const defaults = { conversationId, endpoint: 'agents', model: response.model };
  const options = { context: 'Chat Completions API', insertOnly: true as const };
  const inputs: InputLayout[] = [];
  const savedIds: string[] = [];
  const existing =
    req?.resolvedConversation?.conversationId === conversationId ||
    (req?.body != null &&
      'conversation_id' in req.body &&
      req.body.conversation_id === conversationId);
  signal?.throwIfAborted();
  let reservation: ChatReservation | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let renewal: Promise<void> | undefined;
  try {
    reservation = await deps.reserveChatPublication(
      context.userId,
      conversationId,
      existing,
      chain.messages.length,
    );
    if (!reservation) throw new ChatStorageError();
    const token = reservation.token;
    heartbeat = setInterval(() => {
      if (renewal) return;
      renewal = deps
        .renewChatPublication(token)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          renewal = undefined;
        });
    }, 60_000);
    heartbeat.unref();
    for (const message of chain.messages) {
      signal?.throwIfAborted();
      const { content, shape, refusals } = safeInput(message);
      inputs.push({
        id: message.messageId,
        role: message.role,
        shape,
        ...(message.name && { name: message.name }),
        ...(message.tool_call_id && { tool_call_id: message.tool_call_id }),
        ...(refusals.length && { refusals }),
      });
      const saved = await requireResponseStorageWrite(
        deps.saveMessage(
          context,
          {
            ...defaults,
            messageId: message.messageId,
            parentMessageId: message.parentMessageId,
            isCreatedByUser: message.role === 'user',
            isUserSubmitted: true,
            sender: message.role,
            text: visibleText(content),
            content,
            ...(message.pluginContext?.length && { pluginContext: message.pluginContext }),
          },
          { ...options, chatPublicationRow: reservation.messageRefs[savedIds.length] },
        ),
        { conversationId, messageId: message.messageId },
      );
      if (!saved || typeof saved !== 'object' || !('_id' in saved)) throw new ChatStorageError();
      savedIds.push(String(saved._id));
    }
    const content: Part[] = [];
    if (assistant.reasoning) content.push({ type: 'think', think: assistant.reasoning });
    if (assistant.content !== null) content.push({ type: 'text', text: assistant.content });
    for (const call of assistant.tool_calls ?? [])
      content.push(nativeCall(call.id, call.function.name, call.function.arguments));
    for (const result of assistant.tool_results ?? [])
      content.push(nativeCall(result.call_id, result.name, result.arguments, result.output));
    signal?.throwIfAborted();
    const saved = await requireResponseStorageWrite(
      deps.saveMessage(
        context,
        {
          ...defaults,
          messageId: response.id,
          parentMessageId: chain.parentMessageId,
          isCreatedByUser: false,
          isUserSubmitted: false,
          sender: 'Assistant',
          text: assistant.content ?? '',
          content,
          ...(record && { metadata: record }),
        },
        {
          ...options,
          chatPublicationRow: reservation.messageRefs[savedIds.length],
          chatCompletionReceipt: {
            version: 1,
            publication: reservation.token,
            target: reservation.target,
            created: response.created,
            model: response.model,
            finish: choice.finish_reason,
            usage: response.usage && { ...response.usage },
            inputs,
            results: assistant.tool_results !== undefined,
            incomplete: assistant.tool_results_incomplete === true,
            nullContent: assistant.content === null,
            ...(response.mcp && { mcp: response.mcp }),
            ...(keyId && { keyId }),
          },
        },
      ),
      { conversationId, messageId: response.id },
    );
    if (!saved || typeof saved !== 'object' || !('_id' in saved)) throw new ChatStorageError();
    savedIds.push(String(saved._id));
    signal?.throwIfAborted();
    // Appending all references is one atomic conversation update. Once handed
    // to Mongo, cancellation no longer owns the outcome of this completed run.
    if (!(await deps.renewChatPublication(reservation.token))) throw new ChatStorageError();
    const conversation = await deps.saveConvo(
      context,
      existing ? { conversationId } : { ...defaults, agent_id: response.model },
      {
        context: options.context,
        initialAgentId: response.model,
        noUpsert: existing,
        chatPublication: reservation,
        appendMessageIds: savedIds,
        omitMessages: true,
      },
    );
    await requireResponseStorageWrite(Promise.resolve(conversation), { conversationId });
    await deps.acknowledgeChatPublication(reservation.token);
  } catch (error) {
    if (reservation) {
      try {
        if (await deps.reconcileChatPublication(context.userId, conversationId, reservation))
          return;
      } catch {
        // The durable ticket remains available to the recovery worker.
        throw new ChatStorageError();
      }
    }
    if (signal?.aborted) throw error;
    throw new ChatStorageError();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await renewal;
  }
}
function validRow(row: MessageRow, userId: string, tenantId?: string | null): boolean {
  return (
    String(row.user) === userId &&
    (row.tenantId ?? null) === (tenantId ?? null) &&
    (!row.expiredAt || new Date(row.expiredAt).getTime() > Date.now())
  );
}
function readParts(row: MessageRow): Part[] {
  return Array.isArray(row.content) ? row.content : [];
}
function calls(parts: Part[]): { calls: ToolCall[]; results: ServerToolResult[] } {
  const calls: ToolCall[] = [];
  const results: ServerToolResult[] = [];
  for (const part of parts) {
    if (part.type !== 'tool_call' || !part.tool_call) continue;
    const { id, name, args, output } = part.tool_call;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof args !== 'string') continue;
    if (typeof output === 'string') results.push({ call_id: id, name, arguments: args, output });
    else calls.push({ type: 'function', id, function: { name, arguments: args } });
  }
  return { calls, results };
}
function readCompletion(row: MessageRow, data: Receipt) {
  const parts = readParts(row);
  const projected = calls(parts);
  const reasoning = parts
    .flatMap((part) =>
      part.type === 'think' && typeof part.think === 'string' ? [part.think] : [],
    )
    .join('');
  return {
    id: row.messageId,
    object: 'chat.completion',
    created: data.created,
    model: data.model,
    choices: [
      {
        index: 0,
        finish_reason: data.finish,
        message: {
          role: 'assistant',
          content: data.nullContent ? null : visibleText(parts),
          ...(reasoning && { reasoning }),
          ...(projected.calls.length && { tool_calls: projected.calls }),
          ...(data.results && { tool_results: projected.results }),
          ...(data.incomplete && { tool_results_incomplete: true }),
        },
      },
    ],
    ...(data.usage && { usage: data.usage }),
    ...(data.mcp && { mcp: data.mcp }),
  };
}
function readInput(row: MessageRow, entry: InputLayout) {
  const parts = readParts(row);
  const texts = parts.filter((part) => part.type === 'text');
  const list = calls(parts).calls;
  return {
    id: entry.id,
    role: entry.role,
    content: entry.shape === 'null' ? null : visibleText(parts),
    ...(entry.shape === 'parts' && {
      content_parts: texts.map((part, index) =>
        entry.refusals?.includes(index)
          ? { type: 'refusal', refusal: part.text }
          : { type: 'text', text: part.text },
      ),
    }),
    ...(entry.name && { name: entry.name }),
    ...(entry.tool_call_id && { tool_call_id: entry.tool_call_id }),
    ...(list.length && { tool_calls: list }),
  };
}
/**
 * Lets a key that reaches only its own chats name a conversation in which it received an answer.
 * A completion loads no history: its caller sends it, so there is nothing to cut off here.
 */
export function createChatContinuationCheck(deps: {
  findKeyAnswer: FindKeyAnswer;
}): RequestHandler {
  return async (req, res, next) => {
    const keyId = getLimitedKeyId(req);
    const id = req.body?.conversation_id;
    if (!keyId || typeof id !== 'string') return next();
    try {
      const user = (req.user as { id: string }).id;
      const received = await deps.findKeyAnswer({ user, keyId, id });
      if (received?.conversationId === id) return next();
      sendErrorResponse(res, 404, 'Conversation not found');
    } catch (error) {
      next(error);
    }
  };
}
export function createStoredChatReader(deps: ReadDeps, messages = false): RequestHandler {
  return async (req, res) => {
    const principal = req.user as { id?: string; tenantId?: string } | undefined;
    const user = principal?.id;
    const tenantId = getTenantId() ?? principal?.tenantId;
    const id = req.params.id;
    const missing = () =>
      sendErrorResponse(
        res,
        404,
        'Chat completion not found.',
        'invalid_request_error',
        'chat_completion_not_found',
      );
    if (!user || typeof id !== 'string' || !/^chatcmpl-[\w-]{1,128}$/.test(id))
      return void missing();
    try {
      if (principal?.tenantId != null && principal.tenantId !== tenantId) return void missing();
      const scope = { user, tenantId: tenantId ?? null };
      const loadTerminal = async () =>
        (await deps.getMessages({ ...scope, messageId: id }, '+chatCompletionReceipt'))?.[0];
      const row = await loadTerminal();
      if (!row?._id || !validRow(row, user, tenantId) || row.isCreatedByUser || row.isUserSubmitted)
        return void missing();
      const parsed = receipt.safeParse(row.chatCompletionReceipt);
      if (!parsed.success) return void missing();
      const data = parsed.data;
      const limited = getLimitedKeyId(req);
      if (limited && data.keyId !== limited) return void missing();
      const readParent = (sealed?: boolean) =>
        deps.getConvo(user, row.conversationId, {
          omitMessages: true,
          requiredMessageRef: String(row._id),
          chatPublicationTarget: data.target,
          ...(!sealed && { requiredChatTicket: data.publication }),
        });
      let convo = await readParent(data.sealed);
      if (!convo && !data.sealed) {
        // Acknowledgement may have sealed this same physical terminal and cleared
        // its transient parent proof between the two reads.
        const refreshed = await loadTerminal();
        const latest = receipt.safeParse(refreshed?.chatCompletionReceipt);
        if (
          String(refreshed?._id) === String(row._id) &&
          latest.success &&
          latest.data.sealed &&
          latest.data.publication === data.publication &&
          latest.data.target === data.target
        ) {
          convo = await readParent(true);
        }
      }
      if (
        !convo ||
        (convo.tenantId ?? null) !== (tenantId ?? null) ||
        (convo.expiredAt && new Date(convo.expiredAt).getTime() <= Date.now())
      )
        return void missing();
      const completion = readCompletion(row, data);
      if (!messages) return void res.json(completion);
      const order = req.query.order ?? 'asc';
      const limit = Number(req.query.limit ?? 20);
      const after = req.query.after;
      if (
        (order !== 'asc' && order !== 'desc') ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (after !== undefined && typeof after !== 'string')
      )
        return void sendErrorResponse(res, 400, 'Invalid message pagination.');
      const ids = [...data.inputs.map((entry) => entry.id), row.messageId];
      const lastInput = data.inputs[data.inputs.length - 1];
      if (row.parentMessageId !== (lastInput?.id ?? Constants.NO_PARENT)) return void missing();
      const cursor = typeof after === 'string' ? ids.indexOf(after) : undefined;
      if (cursor === -1) return void sendErrorResponse(res, 400, 'Unknown message cursor.');
      const step = order === 'asc' ? 1 : -1;
      const first = step === 1 ? 0 : ids.length - 1;
      const start = cursor === undefined ? first : cursor + step;
      const positions: number[] = [];
      for (let i = start; i >= 0 && i < ids.length && positions.length < limit; i += step)
        positions.push(i);
      const requested = positions.filter((i) => i < data.inputs.length).map((i) => ids[i]);
      const items = requested.length
        ? ((await deps.getMessages({
            ...scope,
            conversationId: row.conversationId,
            messageId: { $in: requested },
          })) ?? [])
        : [];
      const byId = new Map(items.map((item) => [item.messageId, item]));
      const page = [];
      for (const i of positions) {
        if (i === data.inputs.length) {
          page.push({ id: row.messageId, ...completion.choices[0].message });
          continue;
        }
        const item = byId.get(ids[i]);
        if (
          !item ||
          !validRow(item, user, tenantId) ||
          !item.isUserSubmitted ||
          item.parentMessageId !== (ids[i - 1] ?? Constants.NO_PARENT)
        )
          return void missing();
        page.push(readInput(item, data.inputs[i]));
      }
      const next = start + page.length * step;
      return void res.json({
        object: 'list',
        data: page,
        first_id: page[0]?.id ?? null,
        last_id: page[page.length - 1]?.id ?? null,
        has_more: next >= 0 && next < ids.length,
      });
    } catch {
      return void sendErrorResponse(
        res,
        503,
        'Chat completion storage is unavailable.',
        'server_error',
        'chat_storage_unavailable',
      );
    }
  };
}
