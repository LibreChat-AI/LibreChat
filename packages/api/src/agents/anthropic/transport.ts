import { getRequestId } from '@librechat/data-schemas';
import type { Response as HttpResponse, RequestHandler } from 'express';
import type {
  Response,
  ResponseEvent,
  FunctionCallItem,
  MessageItem,
  OutputItem,
} from '../responses/types';
import type { RedactedThinking } from './reasoning';
import type { MessagesControls } from './request';
import { redactReasoning } from './reasoning';
import { writeGuarded } from '~/utils/events';

type Text = { type: 'text'; text: string };
type Tool = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
type Block = Text | Tool | RedactedThinking;
type Stop = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal';
interface State {
  controls: MessagesControls;
  configure(request: { stream?: boolean; tools?: Array<{ type: string; name?: unknown }> }): void;
  recordFinish(value: unknown): void;
  run<Args extends unknown[]>(
    process: (...args: Args) => Promise<void>,
  ): (...args: Args) => Promise<void>;
  settle(response: Response): void;
  event(event: ResponseEvent): void;
  done(): void;
  render(body: Response, json: (value: unknown) => HttpResponse): HttpResponse;
}
const transports = new WeakMap<HttpResponse, State>();
export function messagesTransport(res: HttpResponse): State | undefined {
  return transports.get(res);
}

export function messagesError(
  status: number,
  message: string,
): { type: 'error'; request_id: string | null; error: { type: string; message: string } } {
  const types: Record<number, string> = {
    400: 'invalid_request_error',
    401: 'authentication_error',
    402: 'billing_error',
    403: 'permission_error',
    404: 'not_found_error',
    413: 'request_too_large',
    429: 'rate_limit_error',
    504: 'timeout_error',
    529: 'overloaded_error',
  };
  return {
    type: 'error',
    request_id: getRequestId() ?? null,
    error: {
      type: types[status] ?? (status < 500 ? 'invalid_request_error' : 'api_error'),
      message,
    },
  };
}
function tool(item: FunctionCallItem): Tool | undefined {
  if (item.status === 'incomplete') return;
  let args: unknown;
  try {
    args = JSON.parse(item.arguments);
  } catch {
    return;
  }
  if (args == null || typeof args !== 'object' || Array.isArray(args)) return;
  return {
    type: 'tool_use',
    id: item.call_id,
    name: item.name,
    input: args as Record<string, unknown>,
  };
}
function usage(response: Response) {
  const cache = response.usage?.input_tokens_details?.cached_tokens ?? 0;
  const writes =
    response.accounting?.calls.reduce((sum, call) => sum + call.cacheWriteTokens, 0) ?? 0;
  return {
    input_tokens: Math.max(0, (response.usage?.input_tokens ?? 0) - cache - writes),
    cache_read_input_tokens: cache,
    cache_creation_input_tokens: writes,
    output_tokens: response.usage?.output_tokens ?? 0,
  };
}
function message(response: Response, names: Set<string>, stop?: Stop) {
  const content: Block[] = [];
  let reason: Stop = stop ?? 'end_turn';
  let incompleteTool = false;
  if (response.incomplete_details?.reason === 'max_output_tokens') reason = 'max_tokens';
  if (response.incomplete_details?.reason === 'content_filter') reason = 'refusal';
  for (const item of response.output) {
    if (item.type === 'message') {
      for (const p of item.content) {
        if (p.type === 'refusal') reason = 'refusal';
        content.push({ type: 'text', text: p.type === 'refusal' ? p.refusal : p.text });
      }
    } else if (item.type === 'reasoning') {
      const block = redactReasoning(item);
      if (block) content.push(block);
    } else if (item.type === 'function_call' && names.has(item.name)) {
      const block = tool(item);
      if (!block) {
        incompleteTool = true;
        continue;
      }
      content.push(block);
      if (reason === 'end_turn') reason = 'tool_use';
    }
  }
  // A truncated or refused response can contain earlier tool blocks. Its terminal reason
  // governs caller execution, and an incomplete argument fragment is never a native tool input.
  if (incompleteTool && reason !== 'max_tokens' && reason !== 'refusal')
    throw new TypeError('Invalid tool input.');
  return {
    id: response.id,
    type: 'message' as const,
    role: 'assistant' as const,
    model: response.model,
    content,
    stop_reason: reason,
    stop_sequence: null,
    usage: usage(response),
  };
}

type FinishBlock = { type: 'tool_use'; id: string } | Text;

/** Reorder only the visible suffix of the interrupted native turn. The shared JSON
 * aggregator groups tools before text. Only already-projected content can be moved. */
function orderFinishedTurn(output: OutputItem[], blocks: FinishBlock[]): OutputItem[] {
  if (!blocks.some((part) => part.type === 'tool_use')) return output;
  const text = output.flatMap((item) =>
    item.type === 'message' ? item.content.map((part, index) => ({ item, part, index })) : [],
  );
  const texts = blocks.filter((block) => block.type === 'text');
  const suffix = text.slice(text.length - texts.length);
  if (
    texts.length > text.length ||
    texts.some((block, i) => {
      const part = suffix[i].part;
      return part.type !== 'output_text' || part.text !== block.text;
    })
  )
    return output;

  const ids = new Set(blocks.flatMap((block) => (block.type === 'tool_use' ? [block.id] : [])));
  const calls = new Map<string, FunctionCallItem>();
  const first = new Map<MessageItem, number>();
  for (const { item, index } of suffix) if (!first.has(item)) first.set(item, index);
  const prior = output.flatMap((item): OutputItem[] => {
    if (item.type === 'function_call' && ids.has(item.call_id)) {
      calls.set(item.call_id, item);
      return [];
    }
    const boundary = item.type === 'message' ? first.get(item) : undefined;
    if (item.type !== 'message' || boundary == null) return [item];
    return boundary ? [{ ...item, content: item.content.slice(0, boundary) }] : [];
  });
  let cursor = 0;
  for (const block of blocks) {
    if (block.type === 'tool_use') {
      const call = calls.get(block.id);
      if (call) prior.push(call);
    } else {
      const { item, part, index } = suffix[cursor++];
      prior.push({ ...item, id: index ? `${item.id}_${index}` : item.id, content: [part] });
    }
  }
  return prior;
}

function createTransport(res: HttpResponse): State {
  const names = new Set<string>();
  let stream = false;
  let started = false;
  let terminal = false;
  let nextIndex = 0;
  let stop: Stop | undefined;
  let finishBlocks: FinishBlock[] = [];
  let possibleTruncations: string[] = [];
  const truncatedIds = new Set<string>();
  const blocks = new Map<string, number>();
  const sse = (type: string, fields: object = {}) =>
    writeGuarded(res, `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  function start(response: Response) {
    if (started) return;
    started = true;
    const initial = message({ ...response, output: [] }, names);
    sse('message_start', {
      message: { ...initial, stop_reason: null, usage: { ...initial.usage, output_tokens: 0 } },
    });
  }
  function open(key: string, content_block: Block) {
    const existing = blocks.get(key);
    if (existing != null) return existing;
    const index = nextIndex++;
    blocks.set(key, index);
    sse('content_block_start', { index, content_block });
    return index;
  }
  function close(key: string) {
    const index = blocks.get(key);
    if (index == null) return;
    sse('content_block_stop', { index });
    blocks.delete(key);
  }
  function finish(response: Response) {
    if (terminal) return;
    const result = message(response, names, stop);
    for (const key of blocks.keys()) close(key);
    sse('message_delta', {
      delta: { stop_reason: result.stop_reason, stop_sequence: null },
      usage: result.usage,
    });
    sse('message_stop');
    terminal = true;
  }
  function fail(message: string) {
    if (terminal) return;
    sse('error', { error: messagesError(500, message).error });
    terminal = true;
  }
  return {
    controls: { failedTools: new Set() },
    configure(request: { stream?: boolean; tools?: Array<{ type: string; name?: unknown }> }) {
      stream = request.stream === true;
      for (const t of request.tools ?? [])
        if (t.type === 'function' && typeof t.name === 'string') names.add(t.name);
    },
    run(process) {
      return async (...args) => {
        try {
          return await process(...args);
        } catch (error) {
          // The SDK refuses to execute any still-open tool in a token-limited model turn.
          // Match its structured error and the finish already observed on the model boundary.
          if (
            !(error instanceof Error) ||
            error.name !== 'OutputTruncationError' ||
            stop !== 'max_tokens' ||
            !('stopReason' in error) ||
            (error.stopReason !== 'max_tokens' && error.stopReason !== 'length') ||
            !('toolCallNames' in error) ||
            !Array.isArray(error.toolCallNames) ||
            !error.toolCallNames.every((name: unknown) => typeof name === 'string')
          )
            throw error;
          if (
            !possibleTruncations.length &&
            !finishBlocks.some((block) => block.type === 'tool_use')
          )
            throw error;
          for (const id of possibleTruncations) truncatedIds.add(id);
        }
      };
    },
    settle(response) {
      if (stop !== 'max_tokens' && stop !== 'refusal') return;
      response.status = 'incomplete';
      response.incomplete_details = {
        reason: stop === 'max_tokens' ? 'max_output_tokens' : 'content_filter',
      };
      response.output = orderFinishedTurn(response.output, finishBlocks).filter(
        (item) => item.type !== 'function_call' || !truncatedIds.has(item.call_id),
      );
    },
    recordFinish(value: unknown) {
      const out = value as
        | {
            content?: Array<{ type?: string; text?: string; id?: string }>;
            tool_calls?: Array<{ id?: string }>;
            tool_call_chunks?: Array<{ id?: string }>;
            invalid_tool_calls?: Array<{ id?: string }>;
            response_metadata?: {
              finish_reason?: string;
              finishReason?: string;
              stop_reason?: string;
              stopReason?: string;
            };
            additional_kwargs?: { stop_reason?: string };
          }
        | undefined;
      const reason =
        out?.response_metadata?.finish_reason ??
        out?.response_metadata?.finishReason ??
        out?.response_metadata?.stop_reason ??
        out?.response_metadata?.stopReason ??
        out?.additional_kwargs?.stop_reason;
      finishBlocks = [];
      possibleTruncations = [];
      stop = undefined;
      if (!reason || !out) return;
      if (['length', 'MAX_TOKENS', 'max_tokens', 'maxTokens'].includes(reason)) stop = 'max_tokens';
      else if (['refusal', 'content_filter'].includes(reason)) stop = 'refusal';
      if (!stop) return;
      if (Array.isArray(out.content)) {
        for (const block of out.content) {
          if (block?.type === 'text' && typeof block.text === 'string')
            finishBlocks.push({ type: 'text', text: block.text });
          if (block?.type === 'tool_use' && typeof block.id === 'string')
            finishBlocks.push({ type: 'tool_use', id: block.id });
        }
      }
      const lastBlock = Array.isArray(out.content)
        ? out.content[out.content.length - 1]
        : undefined;
      const invalid = (out.invalid_tool_calls ?? []).flatMap((call) => (call.id ? [call.id] : []));
      if (lastBlock?.type === 'tool_use' && lastBlock.id)
        possibleTruncations = [...invalid, lastBlock.id];
      else if (finishBlocks.some((part) => part.type === 'tool_use')) possibleTruncations = invalid;
      else {
        const calls = out.tool_call_chunks?.length ? out.tool_call_chunks : out.tool_calls;
        const id = calls?.[calls.length - 1]?.id;
        possibleTruncations = invalid;
        if (!invalid.length && id) possibleTruncations.push(id);
      }
    },
    event(event: ResponseEvent) {
      if (terminal) return;
      switch (event.type) {
        case 'response.created':
          start(event.response);
          break;
        case 'response.content_part.added':
          if (event.part.type === 'output_text' || event.part.type === 'refusal')
            open(`${event.item_id}:${event.content_index}`, { type: 'text', text: '' });
          break;
        case 'response.output_text.delta':
        case 'response.refusal.delta': {
          const index = open(`${event.item_id}:${event.content_index}`, { type: 'text', text: '' });
          sse('content_block_delta', { index, delta: { type: 'text_delta', text: event.delta } });
          break;
        }
        case 'response.content_part.done':
          close(`${event.item_id}:${event.content_index}`);
          break;
        // The shared executor can repair incomplete argument fragments at the terminal item.
        // Emit exactly that JSON. Server-owned tool arguments and results never enter this stream.
        case 'response.output_item.done':
          if (event.item.type === 'reasoning') {
            const block = redactReasoning(event.item);
            if (block) {
              open(event.item.id, block);
              close(event.item.id);
            }
          }
          if (
            event.item.type === 'function_call' &&
            names.has(event.item.name) &&
            !truncatedIds.has(event.item.call_id)
          ) {
            const t = tool(event.item);
            if (!t) break;
            const index = open(t.id, { ...t, input: {} });
            sse('content_block_delta', {
              index,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input) },
            });
            close(t.id);
          }
          break;
        case 'response.completed':
        case 'response.incomplete':
          finish(event.response);
          break;
        case 'error':
          fail(event.error.message);
          break;
        case 'response.failed':
          fail(event.response.error?.message ?? 'Agent execution failed.');
          break;
      }
    },
    done() {
      if (!terminal && started) fail('Agent execution ended before the message completed.');
    },
    render(body: Response, json: (value: unknown) => HttpResponse) {
      const result = message(body, names, stop);
      if (!stream) return json(result);
      // The agent can disable provider streaming. The requested client transport still uses SSE.
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.flushHeaders();
      start(body);
      for (const b of result.content) {
        const key = String(nextIndex);
        if (b.type === 'redacted_thinking') {
          open(key, b);
          close(key);
          continue;
        }
        const index = open(
          key,
          b.type === 'tool_use' ? { ...b, input: {} } : { type: 'text', text: '' },
        );
        const delta =
          b.type === 'tool_use'
            ? { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }
            : { type: 'text_delta', text: b.text };
        sse('content_block_delta', { index, delta });
        close(key);
      }
      finish(body);
      return res.end();
    },
  };
}

/** Keep the actual HTTP connection and cancellation events on the ordinary execution path. */
export const installMessagesTransport: RequestHandler = (req, res, next) => {
  const transport = createTransport(res);
  transports.set(res, transport);
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode >= 400) {
      const error = body as { error?: string | { message?: string }; message?: string } | null;
      const message =
        typeof error?.error === 'string'
          ? error.error
          : (error?.error?.message ?? error?.message ?? 'Request failed.');
      return json(messagesError(res.statusCode, message));
    }
    return transport.render(body as Response, json);
  };
  // Accept either API keys (the SDK default header) or the existing bearer credential. Reject ambiguous identities.
  const key = req.headers['x-api-key'];
  if (key != null) {
    if (
      typeof key !== 'string' ||
      !key.trim() ||
      (req.headers.authorization && req.headers.authorization !== `Bearer ${key}`)
    ) {
      res.status(401).json({ error: 'Conflicting or invalid authentication headers.' });
      return;
    }
    req.headers.authorization = `Bearer ${key}`;
    delete req.headers['x-api-key'];
  }
  next();
};
